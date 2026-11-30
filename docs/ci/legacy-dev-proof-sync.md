# 旧 dev 回归：单节点停挖后，轻端偶发不再推进已证明链尖

**状态：已在真实二进制上复现；保留失败，不以重连、降低目标高度或跳过用例处理。** 这是单节点、无分叉场景，不是 `LC-STORE-006/007` 旧索引回滚的证据。现有记录不区分是轻端处理还是全节点证明响应导致的协议交互问题。

- 版本：CKB `13adbb869278662c5b79a0d62c066281451f5e3e`，轻客户端 `8ea49d477de44d0346d3be82c81ed627f0e66102`。2026-11-30 在断网、仅开放容器内回环的 Ubuntu 24.04 amd64 环境，用[原 Actions 构建](https://github.com/nervosnetwork/ckb-light-test/actions/runs/45769236601)的三个产物，逐个校验包的 SHA-256。
- 场景：一台 dev CKB 和只连接它的一台轻客户端，从创世登记两个 lock；让 `ckb miner -C dev -l 40` 正常退出，不再出块。全节点及内置索引器均已到 40。预期轻端最终证明同一个哈希并扫描到这条链的奖励交易。
- 两次间隔约 78 秒的读数如下。两个后端均保持一个已连接 peer。两次采样时，`proved` 和 `requested` 对应高度的哈希都用全节点 `get_block_hash` 核过；没有请求非规范块。观察窗口内没有截链或新出块。

| 后端 | 两次全节点 tip | 两次轻端 tip / 两个脚本高度 | 同一个 peer 的 requested 高度 |
| --- | --- | --- | --- |
| RocksDB | 40 / `0xcce9c332f60ff3c1cac82e1f53f863635ef36bf793e56665a88fe826bbe29e6f` | 2 / 2、2 | 31 → 21 |
| SQLite | 40 / `0x0073bcccebc1fd52f5e93480ffffeacff3407af31276cb69dbe4b7341cb19f71` | 2 / 2、2 | 13 → 8 |

一次保留协议 trace 的复核中，CKB 稳定在 40，矿工已退出；轻端反复打印 `send get last state proof` 和 `SendLastStateProof … OK(200)`，但已证明高度未变。仅靠脚本高度或单条日志不足以定位到具体客户端源码。

## 与低费测试的区别

[原 RocksDB 日志](https://github.com/nervosnetwork/ckb-light-test/actions/runs/45769236601/job/139745578262)里，旧矿工还在后台出块。用例等待高度 4、看到脚本高度 5 即提交；实际输入 `0x26b809ac997575cc833be762ee7a4d856ffe74b9d75a2754436bd20fff2a2be4:0` 的奖励来自第 **12** 块。两个后端都由全节点实测到这个输入为 `live`；轻端停在 2 时 `get_transaction` 返回 `unknown`。该错误发生在验证手续费之前。

修正后的测试不再用正在变化的索引选第二个输入，而是固定同一奖励，要求轻端认识其规范创建交易，再分别用 1 和 4640 shannons 提交。一次正常连接运行中，SQLite 两条断言都通过；RocksDB 在同步前置条件报 `dev scripts must reach 40: deadline exceeded; last=["0x7","0x7"]`。**仅作诊断的对照**：先停挖再让新轻端连接静止链，两种后端都实际拒绝了低费，接受了正常费，并由全节点确认上链。正式用例不含这个重连步骤。

## 重跑

使用 Node 16，在两个干净环境中分别执行下列命令，第二个环境把 `rocksdb` 换为 `sqlite`。二进制仍位于仓库固定位置；切换的是**源码版本**，不是自定义二进制路径。

```sh
npm ci --legacy-peer-deps --no-audit --no-fund
CKB_LIGHT_CLIENT_BRANCH=8ea49d477de44d0346d3be82c81ed627f0e66102 sh prepare_dev.sh --build-only --backend rocksdb
npm run test-dev -- --grep 'fee too low'
```

该问题不是每轮必现。失败日志应同时给出 `full tip`、`full indexer`、`light tip`、两个 `light scripts` 及 peer 的 `proved/requested`。同产物完整执行 `npm run test-dev` 的失败快照把两种症状分开了：

| 用例 | RocksDB：全节点 / 轻端链尖 / 最低脚本高度 | SQLite：全节点 / 轻端链尖 / 最低脚本高度 |
| --- | --- | --- |
| `DaoLockSizeMismatch`，正常单链出块后、验证 DAO 交易前 | 40 / 5 / 5 | 40 / 2 / 2 |
| `transfer roll back`，已确认转账后 truncate 并挖出更长分支 | 1262 / 1262 / 1252 | 1220 / 1220 / 1210 |

后一项两端 tip **哈希也相同**，但两条脚本都没有越过旧高度；它没有走到最终余额断言。观察到了索引进度停滞，尚未证明旧分支的具体 cell 未回滚。

## 另一个观察：已证明链尖后交易仍为 pending

[SQLite CI 的 `LC-RELAY-01`](https://github.com/nervosnetwork/ckb-light-test/actions/runs/46367746440/job/141687908546) 是不同的故障阶段：全节点已在规范块 7 (`0x6cc017ea54c00e4c80af1635d1747489610ed71f9604d03069352fe151649e70`) 确认交易 `0x9834b00be76a9db997a94382d5b69b416f0316ef6fb9cdb8f5dad027f14beb3e`，新输出为 `live`。180 次查询中，轻端最后 165 次都给出了**同一块 7 的链尖哈希**，但脚本停在 6，交易始终为 `pending`。期间全节点日志有 peer 断开及重连。这既不是交易未传播，也不是上面的「已证明高度停住」。该轮未采集全节点过滤器和轻端协议日志，尚不足以归因于 SQLite 存储或客户端特定模块。用例保留停挖和精确上链断言，补采确认块的 `get_block_filter` 以及轻端 peer 的证明状态。同样二进制的两后端定向复跑均通过，故此项记为间歇现象，不作为修复证明。
