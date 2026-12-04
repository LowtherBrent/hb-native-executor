# hb-native-executor (staging)

HumanoidBeacon 原生执行器（Cloudflare Worker + Workflow）的 staging 部署仓库。
源码与已审计的实施包 v0.5 冻结包逐字节一致（src/**），部署配置见 wrangler.staging.toml。

部署纪律（Pre-merge Gate，022dt 锁定）：
- main 分支受保护：禁止直接推送，必须经 PR 合并；deploy key 不在绕过名单。
- 只有仓库所有者（Brent）合并 PR 后，Cloudflare Workers Builds 才自动部署。
- 非生产分支构建与 Preview 均关闭。
- 生产环境不在本仓库范围。
