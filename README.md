# 清理旧对话（dsh-session-purge）

> English: [README.en.md](README.en.md)

给 DeepSeek Harness（简称 DSH）用的小插件。它会在侧边栏底部加一个垃圾桶按钮，
点一下就把**除了你正在用的那个对话之外**的旧对话全部挪进回收站（7 天内能捞回来），
真正占空间的目录也一起挪走，不然对话列表和磁盘都会一直变长。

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
- **点一下先看，再决定**：第一下只做预览，弹窗里写清楚「会清掉几个对话、释放多少空间」，
  确认了才真的动手；没什么可清的时候直接提示一句，不弹窗。
- **删掉的东西先进回收站**，默认留 7 天，7 天内随时可以在输入框敲 `/purge-undo` 捞回来；
  想立刻腾空间就敲 `/purge-empty`。
- **保留你当前打开的那个对话**，不管你现在停在哪个页面都不会删错。
- **跳过还在运行中的对话**（包括后台的、子代理的），只删确定已经结束的。
- **按住 Shift 点击**，只清理当前这一个项目里的旧对话，别的项目不动。
- **真的挪磁盘**，不是只从列表里隐藏，回收站一清空间就释放出来。
- **列表也会跟着消失**：删掉一个对话时，会同步把它从 DSH 的对话登记表里摘掉，
  侧边栏不会留下点进去就报错的空条目；`/purge-undo` 恢复时会自动登记回去。
- 也会顺便在输入框里支持几个命令：
  - `/purge-old`：立刻清理（命令模式不再弹窗，直接按当前规则执行）。
  - `/purge-sessions`：上一行的别名。
  - `/purge-old --dry-run`：只看不删，告诉你将会删掉几个、能省多少空间。
  - `/purge-old --keep=3`：最近 3 个对话不管死活留着。
  - `/purge-old --project-only`：只清当前项目（等价于按住 Shift 点按钮）。
  - `/purge-old --no-trash`：不进回收站，直接删（不可恢复，慎用）。
  - `/purge-undo`：恢复最近一次清理（`--list` 查看回收站里有哪些批次）。
  - `/purge-empty`：清空回收站，彻底释放空间。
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

- 点侧边栏底部的垃圾桶按钮：第一下是预览，弹窗会写清楚「将清理 N 个旧对话，释放 X」；
  点取消就什么也不做。
- 按住 Shift 再点它：这次只清当前项目里的旧对话。
- 也可以在输入框里直接敲 `/purge-old`、`/purge-undo`、`/purge-empty`。
- 清理完按钮上方会显示一行结果，比如「已清理 12 个旧对话，释放 431.2 MB。已移入回收站，7 天内可用 /purge-undo 恢复。」，几秒后自动消失。
- 手滑了就在输入框敲 `/purge-undo`，最近一批会整体恢复回去（同名目录已存在时不会覆盖，会报失败）。
- 如果还没打开任何对话就点它，会提示「请先打开一个对话再清理。」，不会删东西。

## 回收站长什么样

回收站就是会话根目录下的一个 `.purge-trash` 文件夹，每次清理一个批次：

```
$DSH_HOME/sessions/
├── --D-work-proj-a--/
├── .purge-trash/
│   ├── 20261220-211503-812/
│   │   ├── manifest.json        ← 这批挪了哪些对话、多少字节
│   │   └── --D-work-proj-a--/
│   │       └── session-ccc/     ← 原样躺在这里，/purge-undo 就挪回去
```

- 换盘（会话在 D 盘、回收站在别处）挪不动的话，插件会**拒绝删除并报错**，
  而不是退化成直接 `rm`。`--no-trash` 才走直接删。
- 每批保留天数由配置项 `trashRetentionDays` 决定（默认 7，设 0 表示不自动清，
  只能手动 `/purge-empty`）。

## 想改代码的话

| 部分 | 文件 | 作用 |
| --- | --- | --- |
| 后端 | `lib/index.js` | 注册命令、扫描会话目录、判断哪些能删、挪进回收站或恢复、通知界面刷新列表。 |
| 前端 | `lib/client.js` | 画出那个按钮、取当前对话的 id、先调预览再调执行。 |
| 配置 | `cordis.patch.yml` | 把插件插进 DSH 的插件树。 |

几个容易踩的坑，已经写进代码注释里了：

- 后端插件必须写 `const inject = ["commands"]` 并 `export { apply, inject }`。少这一句，
  DSH 会报 `cannot get property "commands" without inject`，命令静默不注册，按钮点了没反应。
- 会话目录名是编码过的（中文会变成 `~XXXX`），插件会先解码再和会话 id 比较。
- `lib/client.js` 必须保持纯 ASCII：DSH 拼接前端插件代码时，非 ASCII 字符会变成乱码
  并导致整段脚本报错、插件静默不加载。所以里面的中文都写成 `\uXXXX` 转义。
- 按钮文案和确认框文字都在 `lib/client.js` 顶部的 `MESSAGES` / `CONFIRM_TEXT` 里。
- 点按钮走的是「两次往返」：先 `--dry-run` 拿预览，再执行真删。命令模式只有一次，
  所以从输入框敲命令不会弹窗。

## 开发与测试

```bash
# 后端单元测试：假会话目录 + 假 DSH 上下文，不依赖任何第三方库
npm test        # 或者 node test/unit-host.mjs
```

更细的实现说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 许可

MIT，见 [LICENSE](LICENSE)。