# Piko

Windows x64 命令行包管理器：管理桌面软件、开发工具、运行时和 npm CLI，支持多版本安装与切换。Piko 是单文件 EXE，不需要预装 Git、Node 或 Bun。

## 安装

在普通 **PowerShell 5.1 或 PowerShell 7** 中执行：

```powershell
irm https://github.com/KochabStar/piko/releases/latest/download/install.ps1 | iex
```

安装最新稳定版，默认目录为 `%LOCALAPPDATA%\piko`（已设置 `PIKO_HOME` 时沿用该目录），自动加入用户 PATH 并配置默认软件源 `main`。无需管理员权限，不修改系统 PATH 或永久执行策略。

此命令会执行官方发布的安装脚本；脚本校验下载的 ZIP 和 EXE 摘要，发行物目前未签名。需要先审阅脚本、自定义目录、代理或离线安装时，见 [安装指南](INSTALL.md)。其他已打开的终端或 IDE 需重开。

## 开始使用

```powershell
piko --version
piko search node --refresh
piko install main/node
piko use main/node
node --version
```

`install` 安装但不选择命令行默认版本；`use` 选择已安装版本。GUI 软件安装后自动创建开始菜单快捷方式。也可用 `piko use main/node@latest` 一步安装并选择最新版。

## 常用命令

```powershell
piko list                         # 已安装软件
piko info main/node               # 软件信息
piko use main/node@26              # 选择主版本，后续更新仍跟随此范围
piko outdated                     # 检查软件更新
piko update main/node             # 更新指定软件，保留旧版
piko update --all                 # 更新全部已选软件
piko update --yes                 # 升级 Piko 自身
piko uninstall main/node          # 卸载唯一版本或当前默认版本，保留持久化数据
piko cleanup * --dry-run          # 预览旧版本清理
piko reset main/node              # 修复已安装软件的命令入口和数据映射，不重新下载
piko doctor                       # 诊断环境和命令冲突
piko help                         # 完整命令列表
piko help install                 # 某条命令的参数和示例
```

支持精确版本、主／次版本、`latest` 和源声明的渠道。npm CLI 使用 `npm:<包名>`，安装前需先安装并选择受管理的 Node/npm，例如 `piko use npm:prettier@latest`。

### 更新 npm CLI

```powershell
piko use npm:billion-context@latest  # 安装并跟随最新版
piko update npm:billion-context      # 更新已选版本
piko update --all --ignore-scripts   # 批量更新，跳过 npm 脚本及询问
```

`install`、`use …@latest` 和 `update`（含 `--all`）安装新版本时，Piko 会先禁用脚本并校验依赖。遇到 `preinstall`、`install`、`postinstall` 或隐式 `node-gyp rebuild`，交互终端会列出具体包和命令。只有一个包时输入 `y`，多个包时输入要批准的编号（如 `1,3`），直接回车跳过。确认后 Piko 在暂存目录完成构建，成功后才切换默认版本。单独使用 `install` 不切换默认版本。

批准绑定到当前版本、依赖快照和包路径，不会自动授权依赖或下个版本。脚本使用当前用户权限，外部副作用无法自动撤销。CI、管道、`--json` 和安装或更新时的 `--yes` 都不会自动批准。只有 `prepare` 的 registry 包不会触发安装提示。

如需事后处理，先用 `piko scripts list npm:<包名>@<精确版本>` 检查，再用 `piko scripts approve npm:<包名>@<精确版本> --rebuild` 一步批准并重建。手动批准包含该路径声明的 `prepare`，重建会运行当前版本所有已批准的脚本。指定依赖时加 `--package-path`，非交互合并审批和重建需提供 `--yes --binding <审核过的摘要>`。

## 网络和更新检查

下载优先使用 Bun 的 `HTTPS_PROXY`、`HTTP_PROXY` 和 `NO_PROXY` 环境配置。未设置代理环境变量时，Piko 会读取当前用户已启用的 Windows 手动代理和例外列表。每次启动读取一次，不解析 PAC 脚本。关闭 Windows 手动代理后，Piko 不会使用残留的代理地址。

当 GitHub 的较新版本没有匹配的 Windows 安装包时，`piko outdated` 和批量更新显示 `pending`，保留已安装版本。下次运行会重新检查。出现多个匹配文件仍会报错。

### FlClash 虚拟网卡

未启用辅助服务时，FlClash 可以按普通应用更新。已启用服务时，在管理员终端运行 `piko update flclash --approve-admin`，Piko 会同时迁移辅助服务和匹配的核心。未授权时保留原版本。升级涉及服务重启，网络可能短暂中断。服务安装失败时不会选择新版本，但已完成的系统操作不会自动回滚。

从 0.9.6 开始，官方辅助程序将服务部署在 `Program Files\FlClashHelperService`。升级脚本检查服务路径、所属用户、辅助程序和核心摘要。旧版服务仍引用的安装目录会受到清理保护。

## 使用边界

- 默认软件源是 [piko-source](https://github.com/KochabStar/piko-source)，不兼容 Scoop bucket，不接管已有的外部安装。
- 普通安装只下载、校验和解包。Shell 初始化、管理员集成和服务须单独预览授权，不自动提权；向日葵等软件的额外步骤见软件源中的使用指南。
- 多版本共享的持久化数据不随普通卸载删除；更新和回退前请备份重要资料。

## 开发

```powershell
bun install --frozen-lockfile --ignore-scripts
bun run verify
```

使用 Bun 1.4.4，构建输出 `dist/piko.exe`。自定义／离线安装与 Release 发布步骤见 [INSTALL.md](INSTALL.md)。
