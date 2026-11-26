#!/usr/bin/env python3
"""
Re-verify the mainland provider table against WHERE EACH ENDPOINT IS ACTUALLY HOSTED.

WHY THIS EXISTS. `packages/qialike-app/src/region.ts` decides which providers a
mainland machine may see, and the rule (user call, 2026-11-26) is hosting, not
company and not TLD:

    an endpoint hosted in mainland China  → offered there
    an endpoint hosted anywhere else      → withheld there
    a non-mainland machine                → offered everything

That rule cannot be read off the hostname. Two measured counter-examples:

  * `api.kimi.com` is Kimi Code's MAINLAND endpoint (overseas is `api.kimi.ai`), so
    a `.com` heuristic gets it backwards;
  * `api.xiaomimimo.com` resolves to the same China Telecom hosts as
    `token-plan-cn.xiaomimimo.com`, so Xiaomi's pay-as-you-go host IS in China even
    though its Token Plan siblings are split by region.

So the table is a list of MEASUREMENTS, and this script re-takes them. Run it after a
catalogue refresh, when a provider adds a regional endpoint, or when you doubt an
entry. Exit code 1 means the table disagrees with where the endpoints resolve today.

HOSTING IS ONLY THE FIRST RULE. `region.ts` applies a second one after this table: a
provider whose own catalogue resells a foreign model is withheld WHOLE, in either
region (measured: `qiniu-ai`, 30 of its 127 ids). Such a row stays IN this table — its
endpoint really is in China — so a row that passes here can still be absent from
`/models`, and the two checks must not be "fixed" into agreeing.

WHAT IT DOES NOT DO. It does not measure a row whose endpoint is not shipped. Since
0.16.1 there is at most one (`cloudflare-workers-ai`, whose URL template carries the
user's account id): the five rows that shipped NO endpoint at all — `azure`,
`google-vertex`, `databricks`, `snowflake-cortex`, `cloudflare-ai-gateway` — were
deleted from the catalogue instead (user call, 2026-11-26), because a row whose hosting
cannot be measured cannot be classified either. Anything still unmeasurable is
reported as such rather than guessed.

NETWORK. Resolution and geolocation are network calls, which is exactly why this is a
release-time check and not a unit test: `tests/region.test.ts` pins the table's SHAPE
(count, membership, the plugin rows), while this pins its TRUTH.

Usage:
    ./verify-provider-region.py                # 核验并报告
    ./verify-provider-region.py --show-all     # 同时列出全部可解析端点

Exit: 0 = 表与实测一致；1 = 有偏差或无法核验；2 = 网络/环境问题。
"""

from __future__ import annotations

import argparse
import json
import re
import socket
import sys
import time
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
SRC = REPO / "packages" / "qialike-app" / "src"

#: Every template catalogue the build ships. `opencode.ts` declares its two rows
#: inline, so it is read from source rather than a JSON file.
CATALOGUES = [
    "provider-templates.json",
    "china-gateway-templates.json",
    "foreign-gateway-templates.json",
]

#: Hosts that mean "mainland China" for the purpose of this check.
MAINLAND_COUNTRY = "CN"


def read_routes() -> dict[str, str]:
    """Every shipped route and the endpoint it ships with ('' for needsBaseURL)."""
    routes: dict[str, str] = {}
    for name in CATALOGUES:
        path = SRC / name
        if not path.exists():
            continue
        for row in json.loads(path.read_text(encoding="utf-8")):
            routes[row["route"]] = (row.get("baseURL") or "").strip()
    opencode = SRC / "opencode.ts"
    if opencode.exists():
        source = opencode.read_text(encoding="utf-8")
        for match in re.finditer(r"route: '([a-z0-9-]+)'.*?baseURL: '([^']+)'", source, re.S):
            routes.setdefault(match.group(1), match.group(2))
    return routes


def read_table() -> set[str]:
    """The routes `MAINLAND_ROUTES` currently claims are hosted in China."""
    source = (SRC / "region.ts").read_text(encoding="utf-8")
    block = source.split("export const MAINLAND_ROUTES", 1)[1].split("])", 1)[0]
    return set(re.findall(r"^\s+'([a-z0-9-]+)',", block, re.M))


def host_of(url: str) -> str:
    """The hostname of one endpoint, ignoring template placeholders and paths."""
    host = re.sub(r"^https?://", "", url).split("/")[0].split("${")[0]
    return host if "." in host else ""


def resolve(host: str) -> list[str]:
    """Every IPv4 address a hostname resolves to; empty when it does not resolve."""
    try:
        return sorted({entry[4][0] for entry in socket.getaddrinfo(host, None, socket.AF_INET)})
    except OSError:
        return []


def geolocate(ips: list[str]) -> dict[str, tuple[str, str]]:
    """Country code and ISP for each address, in batches of 90 (the free API cap)."""
    out: dict[str, tuple[str, str]] = {}
    for start in range(0, len(ips), 90):
        chunk = ips[start:start + 90]
        body = json.dumps([{"query": ip} for ip in chunk]).encode()
        request = urllib.request.Request(
            "http://ip-api.com/batch?fields=query,countryCode,isp",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                for entry in json.loads(response.read()):
                    out[entry["query"]] = (entry.get("countryCode") or "?", (entry.get("isp") or "")[:40])
        except Exception as error:  # noqa: BLE001 - any failure means "cannot verify"
            print(f"  [warn] geolocation batch failed: {error}", file=sys.stderr)
            break
        time.sleep(2)
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--show-all", action="store_true", help="also list every resolvable endpoint")
    args = parser.parse_args()

    routes = read_routes()
    table = read_table()

    hosts = {route: host_of(url) for route, url in routes.items()}
    measurable = {route: host for route, host in hosts.items() if host}
    unmeasurable = sorted(set(routes) - set(measurable))

    print(f"shipped routes   : {len(routes)}")
    print(f"with an endpoint : {len(measurable)}")
    print(f"needsBaseURL     : {len(unmeasurable)} -> {', '.join(unmeasurable)}")

    resolved = {route: resolve(host) for route, host in measurable.items()}
    unresolved = sorted(route for route, ips in resolved.items() if not ips)
    if unresolved:
        print(f"  [warn] did not resolve: {', '.join(unresolved)}", file=sys.stderr)

    unique_ips = sorted({ip for ips in resolved.values() for ip in ips})
    geo = geolocate(unique_ips)
    if len(geo) < len(unique_ips):
        print(f"  [warn] geolocated {len(geo)}/{len(unique_ips)} addresses;"
              " the comparison below is only as good as that coverage", file=sys.stderr)

    hosted_in_cn: set[str] = set()
    countries: dict[str, str] = {}
    for route, ips in resolved.items():
        codes = sorted({geo.get(ip, ("?", ""))[0] for ip in ips}) or ["-"]
        countries[route] = ",".join(codes)
        # A host is mainland only when EVERY address it answers from is in China: a
        # CDN that also answers from abroad is reachable but not hosted there.
        if ips and all(code == MAINLAND_COUNTRY for code in {geo.get(ip, ("?", ""))[0] for ip in ips}):
            hosted_in_cn.add(route)

    missing = sorted(hosted_in_cn - table)   # hosted in CN but withheld from CN users
    extra = sorted(table - hosted_in_cn)     # claimed mainland but measured elsewhere
    unverifiable = sorted(table & set(unresolved))

    if args.show_all:
        print("\nroute                          country  in_table  host")
        for route in sorted(measurable):
            print(f"  {route:28s} {countries[route]:8s} {'yes' if route in table else '':8s} {measurable[route]}")

    print(f"\ntable entries            : {len(table)}")
    print(f"measured mainland hosts  : {len(hosted_in_cn)}")
    if unverifiable:
        print(f"unverifiable entries     : {', '.join(unverifiable)}")
    print(f"hosted in CN, not in table: {len(missing)}" + (f" -> {', '.join(missing)}" if missing else ""))
    print(f"in table, not hosted in CN: {len(extra)}" + (f" -> {', '.join(extra)}" if extra else ""))

    if missing or extra or unverifiable or unresolved:
        print("\n[FAIL] the table disagrees with where the endpoints resolve."
              " Fix `MAINLAND_ROUTES` in packages/qialike-app/src/region.ts, or record why"
              " a measurement is wrong before changing it.")
        return 1
    print("\n[ok] every table entry is a mainland-hosted endpoint, and no mainland-hosted"
          " endpoint is missing from it")
    return 0


if __name__ == "__main__":
    sys.exit(main())
