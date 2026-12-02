# CKB 测试配置

- `dev/ckb.toml`、`dev/ckb-miner.toml`：固定端口 dev 全节点和矿工配置，使用 CKB 内置索引器。
- `dev/ckb-light-client.toml`：dev 轻客户端模板。启动脚本从本轮全节点读取 peer ID，仅在运行目录的副本中替换占位符。
- `testnet/ckb-light-client.toml`：旧公共测试网用例使用的轻客户端配置，不与 dev 共用节点或数据库。

四个模板最初取自 [startBlockchain 的固定版本](https://github.com/gpBlockchain/startBlockchain/tree/e7e98c5cfe73a7e53ed6a973c3509f1d8a0e6645)（`ckbDevWithIndexAndLightClient/` 和 `ckbLightClient/`）；今后只在本仓库修改。构建和执行都不克隆该项目。为兼容已有的构建缓存，`tmp/startBlockchain/` 仅作为运行目录名称保留，里面不需要有夹具仓库或脚本。

dev 启停由 [legacy-dev-services.sh](../scripts/ci/legacy-dev-services.sh) 负责，测试网入口为 [prepare.sh](../prepare.sh)。隔离集成用例继续按用例动态生成端口与配置，不读取固定端口模板。CI 只传两个可执行文件，模板从与测试相同的提交读取。
