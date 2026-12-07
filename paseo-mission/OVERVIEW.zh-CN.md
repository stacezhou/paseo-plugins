# 目标台（Mission Control）

极简统一的 **目标（Goal）+ 资源（Resource）** 控制面，基于 4 个统一原语（`inspect` / `acquire` / `write` / `release`）与可插拔资源类型插件（`ResourceDriver`）：

- **目标台**：持久意图锚点、扁平依赖 DAG、归档管理、收件箱统一待办，既支持 Git 研发目标也支持纯非 Git 目标。
- **资源台与内置驱动**：
  - `git-branch`：自由创建新分支并在当前分支提交（自动共享持久签出隔离 worktree），仅在合入目标分支（如 `main`）时走 `write` 写操作预检与准入。
  - `agent-session`：原生 Paseo 会话分配、同工作区接力，以及活跃句柄上的自动提醒续跑与静默巡检。
  - `generic` 与自定义插件（`~/.paseo/mission/drivers/*.mjs`）：支持共享只读（不占限额）与独占模式，且 `acquire` / `write` / `release` 均采用柔性约束。
