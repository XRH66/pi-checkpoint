# pi-checkpoint

> 写文件前按轮自动快照，一条命令回滚到之前的状态。
>
> Per-turn file checkpoints and /rewind for Pi.

## 功能

- `write` / `edit` 真的改了文件，才按轮次记下文件原来的内容；被拦下、被拒绝或没改成的不记。新建的文件也会记下，回滚时删除。
- `/rewind [list | last | <编号> | undo]`：查看最近几轮的改动，回滚到某一轮之前（后面的轮次一起回滚），或撤销上一次回滚。
- 确认框列出每个文件会怎样处理；Agent 改过之后又被别人改动的文件会单独标出。
- 给模型两个工具：`checkpoint_list`（列出可回滚的轮次）与 `checkpoint_restore`（回滚，执行前要用户确认）。

## 范围与限制

- 命令行和子智能体改动的文件不记录；超过 5 MB 的文件不留底。这两种情况在列表、确认框和结果里都会说明。
- 每个会话保留最近 30 轮，存在 `~/.pi/agent/xh-checkpoints/<会话 ID>/`，重新打开会话后仍可用；30 天没有新改动的会话自动清理。分叉出的新会话从空列表开始。
- 回滚之后 Agent 又改了文件，那次回滚就不能再撤销。

## 安装

```bash
pi install git:github.com/XRH66/pi-checkpoint
```

更新：`pi update git:github.com/XRH66/pi-checkpoint`。改动见 [CHANGELOG.md](CHANGELOG.md)。

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 许可证

[MIT](LICENSE) © 2026 XRH66
