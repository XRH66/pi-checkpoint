# pi-checkpoint

> 写文件前按轮自动快照，一条命令回滚到之前的状态。
>
> Per-turn file checkpoints and /rewind for Pi.

## 功能

- 在 `write` / `edit` 工具真正落盘之前，按轮次保存文件原始内容；新建的文件也会记下，回滚时删除。
- `/rewind [list | last | <编号>]`：查看最近几轮的改动，或回滚到某一轮之前。
- 给模型两个工具：`checkpoint_list`（列出可回滚的轮次）与 `checkpoint_restore`（回滚，执行前要用户确认）。

## 安装

```bash
pi install git:github.com/XRH66/pi-checkpoint
```

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 许可证

[MIT](LICENSE) © 2026 XRH66
