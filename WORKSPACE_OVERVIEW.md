# 工作区接手说明

整理日期：2026-12-28。依据本地说明与目录，供后续调整定位，不代表完整代码审计或运行验收。

Tauri SSH/SFTP/FTP 客户端；src 为 React 前端，src/api.ts 为 IPC 封装，src-tauri 为 Rust 后端，tests 为现有测试。前端验证 npm run build，桌面开发 npm run tauri dev；修改时保持 IPC 类型一致。

本次基线：分支 main，提交 1c3d30f；整理前 git status --short 无输出。

后续任务先重新检查 Git 状态，阅读目标模块实现与说明，明确验收行为，再修改并执行相关验证。新发现随任务补充。

