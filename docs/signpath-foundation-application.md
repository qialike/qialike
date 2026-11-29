# SignPath Foundation 免费签名 — 申请材料包

> 用途：向 SignPath Foundation 申请**免费**的 Authenticode 代码签名（OSI 开源项目专享）
> 目标产物：`qialike-windows-x64.zip` / `qialike-windows-arm64.zip` 内的 `qialike.exe`
> 状态：材料已就绪，可直接填写

---

## 1. 结论：够格，但有两处需要主动说明

条款逐条比对（依据 [SignPath Foundation 官方条款](https://signpath.org/terms.html)）：

| # | 条款要求 | 你的实际情况 | 判定 |
|---|---|---|---|
| 1 | 无恶意软件 / PUA | 开发者工具，无捆绑、无广告、无降级安装 | ✅ |
| 2 | **OSI 认可的开源许可证** | `LICENSE` = MIT License, Copyright (c) 2026 qialike | ✅ |
| 3 | **无商业双授权** | 全仓库（含 README / CHANGELOG / LICENSE）未出现 commercial / dual / proprietary / 商业 / 授权 任何字样 | ✅ |
| 4 | **无可专有组件** | `THIRD_PARTY_NOTICES.md` 列出全部直接依赖：DeepSeek Harness (MIT)、Cordis (MIT)、ink / react / commander / esbuild / Bun / js-yaml 全部 MIT；bundled 的 13 套配色仅取 hex 值且逐项核验为 MIT | ✅ |
| 5 | 持续维护 | 2026-09-30 起持续提交，最近 8 次提交覆盖 10/27–11/24，基本每周一版 | ✅ |
| 6 | 已发布 | `@qialike/cli@0.16.0` 已在 npm 公开发布；git tag `0.16.0` 存在；GitHub Release 附件齐全 | ✅ |
| 7 | 有文档 | README（英）+ README.zh（中）+ CHANGELOG 双语 + CONTRIBUTING + SECURITY + THIRD_PARTY_NOTICES | ✅ |

### ⚠️ 风险一：网站可能被判定为「商业产品」

仓库里有一条提交信息 `fix(hero): drop the site from the caption, and keep /upgrade on .com`，说明 `qialike.com` 上存在 `/upgrade` 路径。

审核员会点开官网。**如果看到付费订阅/升级入口，可能据此质疑「商业项目」。**

**应对（务必在申请表里主动写清）**：

> The source code is licensed MIT with no dual licensing. `qialike.com` hosts a separate,
> optional paid service (hosted usage), but the software itself is fully functional without it,
> and no part of the distributed binary is licence-gated or proprietary.

关键在于：**签名的二进制本身不依赖任何付费服务即可完整运行**。这一点是真的（自带 62 个 provider，用 `DEEPSEEK_API_KEY` 就能跑），所以可以理直气壮地写。

### ⚠️ 风险二：这是「会执行命令的 AI 工具」，需要主动解释

审核员看到「runs commands itself」会警惕。必须用 README 里已有的事实说明边界，不要等对方来问。

可引用的事实（均出自 README 的 *Security boundaries* 段）：

- 写入受 OS 级沙箱限制在工作区内（Linux bubblewrap / Landlock、macOS Seatbelt、Windows ACL restricted-token）
- `read-only` 模式在无内核隔离时 fail-closed，抛 `SANDBOX_UNAVAILABLE`
- 每次 shell 调用默认需要用户批准，提示语明示该命令拥有用户完整权限
- `.env` 系列、`.git` 内部、凭据文档默认拒读
- **qialike 自身没有任何 analytics 或 telemetry**（README 第 230 行原话）

---

## 2. 申请前必须做的 3 件事

### 2.1 版本策略：已定 —— **用 0.16.0 申请，签名随 0.16.1 发布**

条款第 6 条要求「已发布的形态」。0.16.0 是公开已发布的那一版，正是审核要看的对象。

```
0.16.0  tag + GitHub Release（含 qialike-windows-x64.zip, 59,143,944 B）
        + npm @qialike/cli@0.16.0        ← 申请引用的就是它
0.16.1  本地已提交 2d992cf，未推送      ← 获批后再发
```

**在审批下来之前，不要 push `0.16.1`。** 现在 `origin/main` 仍停在 0.16.0，审核员点开仓库看到的就是已发布的那个版本 —— 这个状态最干净。

**签名 0.16.0 的真正价值：免费验证 bun 载荷。** 拿 0.16.0 的 zip 走一遍签名，就能提前确认 Authenticode 追加证书表之后 `qialike.exe` 是否仍能启动（见第 7 节第 2 条）。这个风险在 0.16.1 上暴露的代价，远高于在 0.16.0 上暴露。

⚠️ **签好的 0.16.0 只能用于验证，不能重新分发**：
- npm 上的 0.16.0 不可变；
- Release 里的 `sha256sums.txt` 已按未签名版本发布；
- 替换 Release 资产会让已公布的哈希失配，并让 `publish-npm.sh` 的校验失败。

**也不要把本文档提交进仓库。** 第 1 节包含「官网有付费入口 → 可能被判定为商业项目 → 如何应对」这类策略分析，审核员读到会视为操纵。

### 2.2 申请引用的对象：远端 0.16.0，不是本地工作区

审核员要的是一个**公开可取**的已发布版本。本地 HEAD 是 0.16.1（未发布），**申请时引用远端 0.16.0**：

| 取哪里 | 地址 | 确认情况 |
|---|---|---|
| **GitHub 源码** | `https://github.com/qialike/qialike/tree/0.16.0` | ✅ tag `0.16.0` → 提交 `76d9997` |
| **GitHub 产物** | `https://github.com/qialike/qialike/releases/tag/0.16.0` | ✅ `qialike-windows-x64.zip` 59,143,944 B |
| **GitCode 镜像** | `https://gitcode.com/qialike/qialike` | ⚠️ 见下方说明 |

**GitCode 的实测情况**：站点显示 `Tags 23`，与 GitHub 的 23 个 tag 数量一致，且本地 24 个发布 tag 中唯一未推送的就是 `0.16.1` —— 所以 0.16.0 在 GitCode 上应当可取，"本地只有 0.16.1、要去远端拿"这个判断成立。

但两点要注意：

1. **GitCode 的 Release 附件是否同步，我没有验证成功**（页面是 JS 渲染的，抓不到资产列表）。签名申请需要审核员**下载 zip**，所以**产物链接用 GitHub 的**，GitCode 只作源码镜像备选。
2. **本地并没有丢掉 0.16.0**：`git archive 0.16.0` 实测可出 1,344,128 字节的源码包。"本地只有 0.16.1" 指的是**工作区/HEAD**，不是历史 —— 30 个本地 tag（24 发布 + 6 backup）都在。

**申请表里写**：

```
Source:  https://github.com/qialike/qialike/tree/0.16.0
Release: https://github.com/qialike/qialike/releases/tag/0.16.0
Mirror:  https://gitcode.com/qialike/qialike
```

`origin/main` 目前仍停在 0.16.0，与上面三行完全自洽 —— **这就是最干净的状态，保持到审批结束**。

### 2.3 准备好与 GitHub 账号关联的邮箱

SignPath 用 GitHub 身份核验项目归属，邮箱要能收到审批信。

---

## 3. 项目说明（英文，可直接粘贴）

> **Project**: qialike — an AI coding agent TUI built on DeepSeek Harness
> **Repo**: https://github.com/qialike/qialike
> **License**: MIT

### 3.1 Short description（一句话，~30 词）

```
qialike is an open-source, MIT-licensed AI coding agent that runs in the terminal: a single-file
executable that reads code, edits files and runs commands under OS-level sandboxing.
```

### 3.2 What the software does（表单正文，~200 词）

```
qialike is a full-screen coding-agent TUI. The user launches it inside a project directory and
describes a task in plain language; the agent reads code, edits files and runs shell commands,
streaming every step to the screen. It supports 62 model providers, and the built-in DeepSeek
endpoint needs only a user-supplied API key.

It is distributed as a single-file executable built with `bun build --compile`. Windows builds are
what we ask you to sign; the deps that go into the binary are all MIT (DeepSeek Harness, Cordis,
ink, react, commander, esbuild, Bun, js-yaml — see THIRD_PARTY_NOTICES.md).

Security boundaries, all enforced in code:
- Writes are confined to the workspace by an OS-level sandbox (bubblewrap/Landlock on Linux,
  Seatbelt on macOS, ACL restricted-token on Windows). Reads and network are unaffected.
- When no kernel confinement is available, the `read-only` mode fails closed with
  SANDBOX_UNAVAILABLE rather than silently degrading.
- Per-call shell approval is required by default, and the prompt states that the command runs
  with the user's full authority.
- `.env` files, .git internals and credential documents are refused outright.
- qialike itself has no analytics or telemetry of its own.
```

### 3.3 需要主动披露的一件事（附在表单备注里）

```
One disclosure, so there are no surprises: the composed profile mounts the upstream harness's
session telemetry in FEEDBACK_ONLY mode. Nothing is uploaded by default — only an explicit
"send feedback" action releases a bounded session prefix. It is disabled entirely with
DSH_TELEMETRY_MODE=DISABLED. This code belongs to the upstream DeepSeek Harness (MIT), and the
behaviour is documented in our README.
```

**为什么要写**：如果审核员翻到代码里的 `session-telemetry-otel` 而你没提，会被当成隐瞒。主动写＝可信。

---

## 4. Artifact Configuration（申请通过后在 SignPath 建）

签名对象是 zip 里的那个 exe。用 `zip-file` 包一层，SignPath 会解包、签名、重新打包返回：

```xml
<artifact-configuration xmlns="http://signpath.io/artifact-configuration">
  <zip-file>
    <pe-file path="qialike.exe">
      <authenticode-sign/>
    </pe-file>
  </zip-file>
</artifact-configuration>
```

若不想让 SignPath 动 zip（保持你自己打包的字节布局），改成顶层直接签裸 exe：

```xml
<artifact-configuration xmlns="http://signpath.io/artifact-configuration">
  <pe-file path="qialike.exe">
    <authenticode-sign/>
  </pe-file>
</artifact-configuration>
```

**建议选第一种**，因为你的 `publish-npm.yml` 是按 `qialike-windows-*.zip` 下载并校验 `sha256sums.txt` 的，让 zip 走完签名再重算哈希，改动面最小。

---

## 5. 表单字段逐项答案

| 字段 | 填什么 |
|---|---|
| Project name | `qialike` |
| Repository URL | `https://github.com/qialike/qialike` |
| Project website | `https://qialike.com` |
| License | `MIT` |
| Which artifacts | Windows x64 + arm64 single-file executables (`qialike.exe`) |
| Build system | `bun build --compile` on Linux (cross-compiled), CI-assembled zip |
| Signing platform | Linux (no Windows runner needed — signing happens on SignPath's side) |
| Maintainer | GitHub 账号 `qialike` |
| 备注 | 粘贴 3.3 的披露内容 |

---

## 6. 通过之后的接线（对应现有流水线）

顺序不能变 —— 签名改写 PE，哈希必须先于签名之后算：

```
build(qialike.exe) → SignPath 签名 → zip → sha256sums.txt → GitHub Release
                                                              ↓
                                              publish-npm.yml 校验哈希后发 npm
```

因为你的发布机是 Linux，**不需要 Windows runner**，Pure 的 GitHub Action 或 REST 调用都行：

```yaml
- name: Submit signing request
  uses: signpath/github-action-submit-signing-request@v1
  with:
    api-token:        '${{ secrets.SIGNPATH_API_TOKEN }}'
    connector-token:  '${{ secrets.SIGNPATH_CONNECTOR_TOKEN }}'
    organization-id:  '<org-uuid>'
    project-slug:     'qialike'
    signing-policy-slug: 'release-signing'
    artifact-configuration-slug: 'windows-zip'
    github-artifact-id: '${{ steps.upload.outputs.artifact-id }}'
    wait-for-completion: true
    output-artifact-directory: 'signed'
```

---

## 7. 签完必须验的三件事

1. **签名有效且带时间戳**
   ```powershell
   Get-AuthenticodeSignature .\qialike.exe | Format-List Status, @{n='Signer';e={$_.SignerCertificate.Subject}}
   ```
   期望 `Status = Valid`。时间戳缺失的话，证书到期后已发布版本的签名会一并失效。

2. **bun 载荷没被破坏**（本项目特有风险）
   Authenticode 会往 PE 末尾追加证书表，而 `bun build --compile` 的单文件有偏移结构。必须实测：
   ```bash
   qialike.exe --version
   bun run test
   ```
   建议做成 CI 硬门，起不来就阻断发布。

3. **哈希重算**，让 `publish-npm.yml` 的 `sha256sum -c` 继续生效。

---

## 8. 审核预期与失败预案

| 项目 | 预期 |
|---|---|
| 审核周期 | 1–2 周（自由裁量，含项目声誉评估） |
| 通过率 | 材料齐全的 MIT 项目通常较高，但**不保证** |
| 最可能的拒绝理由 | 官网存在付费入口 → 判定为商业项目 |

**如果被拒**，按顺序退：

1. 回信说明「代码 MIT 无双重授权、二进制无功能门槛」，附 README 的 Data and responsibility 段
2. 仍拒 → **上架 Microsoft Store**（微软重签，永久免费，代价是审核 1–3 天）
3. 都不行 → 才买 Certum 个人版 ¥600/年；一次买三年，且此后不再换 CA

---

## 9. 一句话总结

材料是齐的，两处风险都靠**主动披露**化解：付费入口说明清楚、AI 执行命令的沙箱边界说明清楚。**别等审核员来问，先写进去。**
