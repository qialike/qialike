# Windows 二进制代码签名方案

> 状态：**提案**（尚未实施）
> 范围：`qialike.exe`（`windows-x64` / `windows-arm64`）的 Authenticode 签名接入
> 前提：发布流水线在独立的 Linux 机器上运行，`bun build --compile` 交叉编译 Windows 产物

---

## 1. 摘要

Windows 11 的 **Smart App Control（SAC）** 会拦截未签名的 `qialike.exe`，且**每次 `npm i -g` 更新都会重写二进制、重置其信誉**，把用户重新推回拦截窗口。`reinstall: npm i -g …` 这句提示不只是无用，而是负向的——照做只会延长不可用时间。

**解决办法只有一条主线：给 Windows 产物做 Authenticode 签名并带时间戳。**

- 签名位置有唯一硬约束：**必须在打包 zip 之前**（签名会改写 PE，哈希失效）。
- Linux 发布机上有两条可行路径：**SignPath.io**（服务端签名，Linux 友好，开源免费）与 **Azure Trusted Signing**（需 Windows runner 或自研 REST 客户端）。
- 重要预期管理：**签名不等于立刻躲开 SAC**。全新证书同样零信誉，只有 EV 证书能发布即获信誉。

---

## 2. 问题与根因

### 2.1 现象

在 Windows Terminal 运行 `qialike` 失败：

```
qialike: failed to launch C:\Users\43418\AppData\Roaming\npm\node_modules\
  @qialike\cli\node_modules\@qialike\cli-win32-x64\qialike.exe

  spawnSync C:\...\qialike.exe UNKNOWN

  If the file exists and this persists the download may be incomplete —
  reinstall: npm i -g @qialike/cli-win32-x64@0.15.0
```

### 2.2 根因：Smart App Control 拦截，不是下载损坏

二进制本身完好：`142,184,960` 字节、`MZ` 头、`PE Machine=0x8664`(x64)、无未完成标记、无 MOTW。

真正的拦截来自 **Windows 代码完整性策略**，CodeIntegrity 事件日志留有完整证据：

```
事件 3033 / 3077
  Code Integrity determined that a process (…\nodejs\node.exe) attempted to load
  …\@qialike\cli-win32-x64\qialike.exe that did not meet the Enterprise signing
  level requirements  (Policy ID:{0283ac0f-fff1-49ae-ada1-8a933130cad6})
事件 3118  Smart App Control Block Details
```

`{0283AC0F-FFF1-49AE-ADA1-8A933130CAD6}` 即 SAC 自身的 WDAC 策略。该 exe 的 `Get-AuthenticodeSignature` 结果为 **`NotSigned`**。

### 2.3 证据链

| 项目 | 值 |
|---|---|
| 系统 | build `26300.9974` / 26H2 / `ge_release`，Pro |
| SAC 状态 | `VerifiedAndReputablePolicyState = 1`（强制开启） |
| SAC 来源 | `SAC_EnforcementReason = 1`，`SAC_PreviousState = 0xFFFFFFFF`（**从未手动开关过**，系统自行从评估模式转入强制） |
| 策略文件 | `{60FD87F8-…}.cip` 于 **2026-11-11 08:45:44** 写入 `CiPolicies\Active`，含 `Microsoft Windows Endpoint Security Policy` / `SignedPolicySessionOnlyLock` / `10.0.29526.0` |
| 同日更新 | KB5132061、KB5132688（11/11）；KB5127694 等（10/20 装机日） |
| 每次开机 | 事件 3099：`Refreshed and activated Code Integrity policy {1678656c} VerifiedAndReputableDesktopFlightSupplemental` |
| 首次拦截 | 11/17 11:48:31 |

这也解释了「升级之前没有这个问题」：新装系统先以**评估模式**静默观察，期满后自动切入强制模式，于是同一台机器、同一个程序，前后表现相反（参考 [SAC 生命周期说明](https://m.163.com/dy/article/KGTHLKLR0511BLFD.html?spss=adap_pc)、[同类策略 ID 案例](https://community.sw.siemens.com/s/question/0D5Vb00001eXgsRKAS/solid-edge-2d-drafting-2026-blocked-by-smart-app-control-unsigned-dlls-in-build-2260001004-is-there-a-signed-update)）。

### 2.4 拦截并非 qialike 专属

8 天内该日志共 1060 条事件、**195 条拦截**，涉及：

- Kdenlive：`Qt6Widgets.dll`、`libKF6*.dll`、`libmlt*.dll`（frei0r 效果器）
- 7-Zip：`7z.dll`
- Python 生态：`_sentencepiece.cp310-win_amd64.pyd`（**两天内被拦 124 次**）、`pip.exe`、`enums.cp313.pyd`、`_pydantic_core.pyd`
- Torch/CUDA：`c10_cuda.dll`、`torch_cpu.dll`
- 其他：`opentoonz-mcp.exe`、`ctranslate2.dll`、`manimpango`

### 2.5 为什么偏偏是「刚装好那几分钟」

事件 3118 的字段直接给出判定依据：

```
DefenderCalled              : true
DefenderCloudCallRequested  : true
DefenderMadeCloudCall       : false      ← 想查云端信誉，未查成
TTLValid                    : false
DefenderTrust               : -16777216  ← 无信任
CachedDefenderTrustExpiryTime : 0
```

拿不到云端裁决、又无有效签名 → 默认拒绝。等信誉查询成功并缓存后才放行。qialike 的真实时间线：

```
02:48:39  exe 写入（新 SHA256 → 零信誉）
02:48:59 / 02:49:18 / 02:49:34   拦截
02:51:37 / 02:51:43 / 02:51:57   拦截
02:52:05  放行 —— 此后 9 小时零拦截，--version 持续 exit 0
```

**但「等一会就好」不是普适规律**：`_sentencepiece…pyd` 被连续拦了 124 次，说明部分未签名文件永远等不到信任。qialike 能恢复，是因为它拿到了云信誉结论。

### 2.6 报错信息为何误导

`spawnSync` 把 code-integrity 拒绝映射成 `UNKNOWN`（libuv 无对应 errno），启动器只打印 `result.error.message`，随后套用了「下载可能不完整，请重装」的兜底文案。这把签名策略问题说成了下载问题，而重装**恰恰是最坏的操作**（见第 3 节）。

---

## 3. 为什么必须走签名：每次更新都重置信誉

`npm i -g @qialike/cli` 的升级过程会重写 142 MB 的 exe → **新 SHA256 → 信誉归零 → 重新进入拦截窗口**。

这解释了观测到的现象：02:44–02:48 那几次连续写入，伴随的正是随后连续的拦截。**那不是装坏了，是重装亲手重置了唯一让它能跑的状态。**

结论：

- 启动器里「reinstall: npm i -g …」应当移除或改写为「被 Windows 安全策略拦截」的诊断指引。
- 从产品角度，签名是把用户从「每次升级都可能打不开」中解救出来的唯一手段。

---

## 4. 签名在流水线中的位置（唯一硬约束）

当前流程（Linux 发布机）：

```
bun build --compile  →  dist/windows-{x64,arm64}/qialike.exe
                     →  release-archive.sh 打包 qialike-windows-<arch>.zip + sha256sums.txt
                     →  推 Release 资产
                     →  publish-npm.yml 按 sha256sums.txt 校验后发布 npm
```

正确顺序：

```
build  →  sign qialike.exe   ← 新增
       →  zip → sha256sums.txt
       →  Release 资产 → publish-npm.yml（无需改动）
```

**反例**：在 zip 之后再签名，`publish-npm.yml` 中的 `sha256sum -c`（校验清单）会立即失败，因为签名改写了文件字节。

因此签名应做成 `release-archive.sh` 打包前的**可选 stage**（例如 `--sign` / `--no-sign`）：未配置凭据时跳过并打 warning，而不是硬失败。

---

## 5. 方案 A：SignPath.io（推荐）

**优势**：签名在 SignPath 服务端完成，**Linux runner 只负责上传/下载产物**，不需要 Windows runner 或 `signtool.exe`。qialike 为 MIT 许可，可申请 SignPath Foundation 的免费开源额度。

### 5.1 前置（一次性，网页操作）

1. 以 GitHub 组织账号注册 signpath.io，申请 **Foundation**（开源免费，需提供 OSI 许可证明；仓库已有 MIT `LICENSE`）。
2. 建 **Project**（如 `qialike`）→ 建 **Signing Policy**（如 `release-signing`，可加人工审批）。
3. 建 **Artifact Configuration**（XML），声明要签的文件：
   ```xml
   <artifact-configuration xmlns="http://signpath.io/artifact-configuration">
     <zip-file>
       <pe-file path="qialike.exe">
         <authenticode-sign/>
       </pe-file>
     </zip-file>
   </artifact-configuration>
   ```
   该配置以 **zip 为输入**：可直接对 `qialike-windows-x64.zip` 签名（省一次解压），或把 `pe-file` 提到顶层改为签裸 exe。
4. 生成 **API token**（CI 用）与 **Connector token**（GitHub Action 用）。
5. 存入 GitHub Secrets：`SIGNPATH_API_TOKEN`、`SIGNPATH_CONNECTOR_TOKEN`，并将 job 绑定到受保护的 `environment`（复用现有 `npm-publish` 的做法）。

### 5.2 GitHub Actions 接线

```yaml
# .github/workflows/sign-windows.yml
name: sign-windows
on:
  workflow_call:
    inputs:
      version: { required: true, type: string }

permissions:
  contents: read

jobs:
  sign:
    runs-on: ubuntu-24.04          # Linux 可行：签名在 SignPath 服务端完成
    environment: windows-signing
    steps:
      - uses: actions/checkout@v4

      - name: 取未签名的 zip
        env: { GH_TOKEN: '${{ secrets.GITHUB_TOKEN }}' }
        run: |
          set -euo pipefail
          mkdir -p unsigned
          for t in x64 arm64; do
            gh release download "${{ inputs.version }}" \
               --dir unsigned --pattern "qialike-windows-$t.zip"
          done

      - name: 上传未签名产物
        id: up
        uses: actions/upload-artifact@v4
        with:
          name: unsigned-windows
          path: unsigned/*.zip

      - name: 提交签名请求
        uses: signpath/github-action-submit-signing-request@v1
        with:
          api-token:                    '${{ secrets.SIGNPATH_API_TOKEN }}'
          connector-token:              '${{ secrets.SIGNPATH_CONNECTOR_TOKEN }}'
          organization-id:              '<your-org-uuid>'
          project-slug:                 'qialike'
          signing-policy-slug:          'release-signing'
          artifact-configuration-slug:  'windows-zip'
          github-artifact-id:           '${{ steps.up.outputs.artifact-id }}'
          wait-for-completion:          true
          output-artifact-directory:    'signed'

      - name: 上传已签名产物
        uses: actions/upload-artifact@v4
        with:
          name: signed-windows
          path: signed/*.zip
```

签完后用 `signed/*.zip` 覆盖 Release 资产，并**重算 `sha256sums.txt`**，后续流程不变。

### 5.3 不走 GitHub Actions 的等价路径

发布机是独立 Linux 机器时，可用 SignPath REST API 包一个 `scripts/release/sign-windows.sh`（纯 `curl` + `jq`）：

```
POST /api/v1/projects/{projectId}/signingRequests     # 创建请求并上传 artifact
GET  /api/v1/projects/{projectId}/signingRequests/{id} # 轮询状态
GET  …/{id}/signedArtifact                            # 下载签名结果
```

参数与上面的 Action 输入一一对应（organization / project / signingPolicy / artifactConfiguration）。

---

## 6. 方案 B：Azure Trusted Signing

**现实**：官方工具链偏 Windows——`signtool.exe` 仅 Windows 可用，官方 `azure/trusted-signing-action` 也建议 `runs-on: windows-latest`。纯 Linux 发布机有两种走法。

### 6.1 B1：增加一次性 Windows job（省事）

```yaml
  sign:
    runs-on: windows-latest
    steps:
      - uses: azure/trusted-signing-action@v0
        with:
          azure-tenant-id:               '${{ secrets.AZURE_TENANT_ID }}'
          azure-client-id:               '${{ secrets.AZURE_CLIENT_ID }}'   # 联合身份凭据
          azure-client-secret:           ''                                 # OIDC 时留空
          endpoint:                      'https://<region>.codesigning.azure.net'
          trusted-signing-account-name:  '<account>'
          certificate-profile-name:      '<profile>'
          files-folder:                  'unsigned'
          files-folder-filter:           'exe'
          file-digest:                   'SHA256'
          timestamp-rfc3161:             'http://timestamp.acs.microsoft.com'
          timestamp-digest:              'SHA256'
```

### 6.2 B2：保持 Linux（走 REST/SDK）

Trusted Signing 提供 .NET / Java / Python SDK，可从 Linux 发起签名请求（底层为 `Sign` API）。但官方 `trusted-signing-cli` 依赖 `signtool`，**Linux 上跑不通**，需要自研调用层。

> **建议**：除非有明确理由，不要为此自研客户端——直接用方案 A。

### 6.3 前置

- Azure 订阅，并通过 Trusted Signing 的**身份验证**（个人开发者有地区/资质限制；组织走正规渠道）
- 建 **Trusted Signing Account** + **Certificate Profile**（选 `PublicTrust`）
- 认证使用 **Workload Identity Federation**（GitHub OIDC → Azure），**不存 client secret**，与项目「全程无长期令牌」的纪律一致
- 授权：给该 federated credential 授予 `Trusted Signing Certificate Profile Signer`

---

## 7. 方案对比

| 维度 | SignPath.io | Azure Trusted Signing |
|---|---|---|
| Linux 发布机可用 | ✅ 服务端签名 | ⚠️ 需 Windows runner，或自研 REST |
| 开源免费 | ✅ Foundation 计划 | ❌ 按量计费 |
| 接入成本 | 低（官方 Action / 简单 REST） | 中（Azure 身份与资质门槛） |
| 证书类型 | OV（Foundation 提供） | PublicTrust（OV 级） |
| 对 SAC 的即时效果 | 有签名，信誉需累积 | 同左 |

---

## 8. 验收清单（签完必须验三件事）

### 8.1 签名有效

在任意 Windows 机器上：

```powershell
Get-AuthenticodeSignature .\qialike.exe |
  Format-List Status, StatusMessage, @{n='Signer';e={$_.SignerCertificate.Subject}}
# 期望 Status = Valid
```

再用 `signtool verify /pa /all /v qialike.exe` 复核。

**时间戳必须带**（`/tr` 或 `timestamp-rfc3161`）：否则证书到期后，**已发布的旧版本签名会全部失效**，退回未签名状态。

### 8.2 签名未破坏 bun 载荷（关键风险点）

`bun build --compile` 生成的是单文件自解压 exe，内部存在偏移表；Authenticode 会向 PE 末尾追加证书表。理论上偏移从文件起始计算，尾部追加不影响；但**不应赌**，必须实测：

```bash
qialike.exe --version     # 能否启动
bun run test              # smoke test（键控合成测试）
```

建议把这两步做成 CI 强制门：签名失败或二进制起不来即阻断发布。

### 8.3 哈希重算

重新生成 `sha256sums.txt`，确保 `publish-npm.yml` 的 `sha256sum -c` 继续有效。

---

## 9. 重要预期管理：签名 ≠ 立刻躲开 SAC

SAC 的判定顺序是「**云信誉优先，取不到才看签名**」。一个全新的 OV 证书在发布初期同样是零信誉，仍可能被拦，直到攒出信誉。这正是 3118 中 `DefenderMadeCloudCall: false` / `DefenderTrust: -16777216` 所描述的处境。

| 证书类型 | 对 SAC 的效果 |
|---|---|
| **EV 代码签名** | 发布即获信誉，几乎立即放行——最贴近「升级前没有这个问题」的体验 |
| **OV / SignPath Foundation** | 有签名，但信誉仍需累积，早期版本仍可能有拦截窗口 |
| **不签名** | 每次从零开始，且每次 `npm i -g` 更新都重置信誉 |

若目标是「用户装完立刻能跑」，EV 是唯一稳妥选项；SignPath Foundation 的价值在于免费、开源合规、且随信誉累积逐步改善。

---

## 10. 落地顺序建议

1. **最低成本改造**：把签名做成 `release-archive.sh` 中 zip 之前的可选步骤（`--sign` / `--no-sign`），缺凭据时跳过并 warning。
2. **接 SignPath Foundation**：免费、Linux 友好、无需自研客户端。
3. **观察拦截窗口**：若仍影响首次体验，再评估 EV 证书。
4. **修正启动器文案**：替换 `bin/qialike.js` 中「reinstall: npm i -g …」的误导提示，改为指向 SAC / 代码完整性诊断。

---

## 11. 附录：诊断命令

确认是否被 SAC 拦截（事件 3077 会指明策略 ID）：

```powershell
Get-WinEvent Microsoft-Windows-CodeIntegrity/Operational |
  Where-Object Message -match 'qialike'
```

查看 SAC 状态（`1` 强制 / `0` 关闭 / `2` 评估）：

```powershell
Get-ItemProperty HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy |
  Select-Object VerifiedAndReputablePolicyState, SAC_EnforcementReason, SAC_PreviousState
```

读取 3118 的判定细节（区分「等信誉」还是「永远不会过」）：

```powershell
(Get-WinEvent Microsoft-Windows-CodeIntegrity/Operational |
   Where-Object Id -eq 3118).ToXml() |
  Select-String 'DefenderMadeCloudCall|DefenderTrust|TTLValid'
```

查看是否有其他 WDAC 策略生效：

```powershell
Get-ChildItem C:\Windows\System32\CodeIntegrity\CiPolicies\Active |
  Select-Object Name, Length, LastWriteTime
```

---

## 12. 已知限制与待确认项

- **`result.error.code` 未实测**：文件现已被放行，无法复现 `'UNKNOWN'`。启动器改造时应同时兜 `EACCES` / `EPERM`，并以「文件头是否为 `MZ`」作为「完整 vs 截断」的分水岭。
- **签名对 bun 单文件载荷的影响未实测**：需在 8.2 的门里验证。
- **SAC 开关策略随版本变动**：微软已在 Insider 版本放开随时开关，但官方仍声明**无按应用白名单**（[参考](https://learn.microsoft.com/en-us/answers/questions/6080383/microsoft-smart-app-control-is-taking-away-user-ch)）。依据此结论做决策时需重新核实。
