# pi-tern

这是给 WSL 中的 Pi 1.10 使用的本地消息扩展。只处理助手回复正文，保留 Pi 的输入框、工具调用、流式输出和会话原文。回复完成后，扩展让 Tern 在原位置排版。无需单独安装 npm 依赖。

## 使用

在 Windows 版 Tern 中进入 WSL，确认 Tern 允许 Native program surfaces，然后运行 `pi --tui-mode regular`。这个参数只影响本次启动。全屏模式以及未检测到兼容终端时，Pi 保留原有显示。请直接在 Tern 里启动，扩展会跳过 tmux、screen 和 Zellij。

在 Pi 输入框中输入 `/rich` 可查看终端状态、排版模式和图片开关。

| 命令 | 效果 |
| --- | --- |
| `/rich on` | 自动识别公式、图表、图片和部分 HTML，普通文字沿用 Pi 的样式 |
| `/rich all` | 交给 Tern 排版所有完成的助手回复正文 |
| `/rich off` | 使用 Pi 原有的消息显示方式 |
| `/rich images on` | 允许 Markdown 和 HTML 图片自动加载 |
| `/rich images off` | 关闭普通图片的自动加载，仍可显示 SVG 代码块和公式 |
| `/rich demo` | 打开或收起本地示例，不调用模型 |

模式和图片开关分别保存。切换选项或收起示例可能让 Pi 重绘，清除终端的部分回滚记录。示例不会写入会话。

## 图片与排版

- 支持 `![示意图](./figure.png)`、`![示意图](/mnt/c/figures/plot.svg)`、`<img src="/home/kaelvio/example.png" width="240">` 和内嵌的 `data:image/…;base64,…`。相对路径基于 Pi 的工作目录。Windows Tern 连接 WSL 时，扩展在显示前转换常见的 WSL 路径。
- 开启图片后，消息中的远程图片链接可能会让 Tern 自动向对应网址发起请求，包括重新显示历史消息时。可以用 `/rich images off` 单独关闭。
- 自动模式识别 `$x^2$`、`$$…$$`、`\(…\)`、`\[…\]`、部分公式环境，以及标记为 `math`、`tex`、`latex`、`svg`、`mermaid`、`tikz` 的围栏代码块。渲染范围取决于当前 Tern 版本和 Pi 的其他显示选项。HTML 仅支持部分标签。复杂的 TikZ-CD 交换图可先导出 SVG，再用普通图片语法引用。

## 安装与配置

如需长期启用，在 WSL 的 `~/.pi/agent/settings.json` 中，将 `~/pi-plugins/pi-tern/index.ts` 加到已有的 `extensions` 数组末尾，保留其他字段。仓库位于其他目录时请相应调整路径。已注册的扩展无需再用 `-e` 加载。配置示例节选如下。

```json
{
  "extensions": ["~/pi-plugins/pi-tern/index.ts"],
  "pi-tern": {
    "mode": "on",
    "images": true
  }
}
```

若设置了 `PI_CODING_AGENT_DIR`，使用该目录下的 `settings.json`。别同时载入旧版 `tern-messages.ts`，两者都注册了 `/rich`。卸载时移除扩展路径和 `pi-tern` 字段后重新启动 Pi 即可。
