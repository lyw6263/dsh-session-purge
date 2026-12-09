# 清理旧对话（dsh-session-purge）

> English: [README.en.md](README.en.md)

给 DeepSeek Harness（简称 DSH）用的小插件。它会在侧边栏底部加一个垃圾桶按钮，
点一下就把**除了你正在用的那个对话之外**的旧对话全部删掉，磁盘上的会话目录也一起删，
不然对话列表会一直变长。

```
┌ 对话列表 ────────────────────┐
│  …                           │
│                              │
├──────────────────────────────┤
│  🗑  ⚙  ⋯   ← 新按钮在这里    │
└──────────────────────────────┘
```

## 它能做什么

- 侧边栏底部、设置按钮旁边多一个按钮，鼠标放上去显示「清理旧对话」。
- **保留你当前打开的那个对话**，不管你现在停在哪个页面都不会删错。
- **跳过还在运行中的对话**（包括后台的、子代理的），只删确定已经结束的。
- **真的删磁盘**，不是只从列表里隐藏，所以空间会释放出来。
- 也会顺便在输入框里支持两个命令：
  - `/purge-old`：立刻清理（点按钮会先弹确认框，用命令则直接执行）。
  - `/purge-sessions`：上一行的别名。
  - `/purge-old --dry-run`：只看不删，告诉你将会删掉几个、能省多少空间。
- **兜底保护**：如果判断不出你正在用哪个对话，它一个都不删，直接报错返回，
  绝不会把列表清空。

## 安装

1. 把仓库克隆到本地：

   ```bash
   git clone https://github.com/lyw6263/dsh-session-purge.git
   ```

2. 把它链接进你的 DSH 配置目录（默认是 `~/.dsh/profiles/desktop`）。
   在 Windows 上可以直接建一个目录联接，这样以后 `git pull` 就能生效：

   ```powershell
   cmd /c mklink /J "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\dsh-session-purge" "D:\路径\dsh-session-purge"
   ```

3. 打开 `~/.dsh/profiles/desktop/package.json`，在 `dsh.profile.bundles` 数组末尾
   加一行 `"@local/dsh-session-purge"`。

4. 重启 DSH 应用（后端部分只在启动时加载一次；界面部分刷新页面即可）。

想卸载的话：到「设置 → 插件」里关掉它，或者把上面加的那一行删掉，再删掉链接的目录。

## 怎么用

- 点侧边栏底部的垃圾桶按钮，会先弹一个确认框，写清楚会发生什么；点取消就什么也不做。
- 也可以在输入框里直接敲 `/purge-old`。
- 清理完按钮上方会显示一行结果，比如「已清理 12 个旧对话，释放 431.2 MB。」，几秒后自动消失。
- 如果还没打开任何对话就点它，会提示「请先打开一个对话再清理。」，不会删东西。

## 想改代码的话

| 部分 | 文件 | 作用 |
| --- | --- | --- |
| 后端 | `lib/index.js` | 注册命令、扫描会话目录、判断哪些能删、删除目录、通知界面刷新列表。 |
| 前端 | `lib/client.js` | 画出那个按钮、取当前对话的 id、调用内置的 `commands/execute` 接口。 |
| 配置 | `cordis.patch.yml` | 把插件插进 DSH 的插件树。 |

几个容易踩的坑，已经写进代码注释里了：

- 后端插件必须写 `const inject = ["commands"]` 并 `export { apply, inject }`。少这一句，
  DSH 会报 `cannot get property "commands" without inject`，命令静默不注册，按钮点了没反应。
- 会话目录名是编码过的（中文会变成 `~XXXX`），插件会先解码再和会话 id 比较。
- `lib/client.js` 必须保持纯 ASCII：DSH 拼接前端插件代码时，非 ASCII 字符会变成乱码
  并导致整段脚本报错、插件静默不加载。所以里面的中文都写成 `\uXXXX` 转义。
- 按钮文案和确认框文字都在 `lib/client.js` 顶部的 `MESSAGES` / `CONFIRM_TEXT` 里。

## 开发与测试

```bash
# 后端单元测试：假会话目录 + 假 DSH 上下文，不依赖任何第三方库
npm test        # 或者 node test/unit-host.mjs
```

更细的实现说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 许可

MIT，见 [LICENSE](LICENSE)。