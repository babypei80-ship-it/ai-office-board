# 美术素材来源与授权

`avatars/`、`sprites/` 以及由它们生成的 `web/assets/` 图片随本仓库公开分发。版权人 Lei Pei（2026），默认与代码同样按根目录 [LICENSE](LICENSE) 的 MIT 条款授权。

The artwork in `avatars/`, `sprites/`, and generated `web/assets/` is distributed with this repository. Copyright (c) 2026 Lei Pei. Unless stated otherwise, it is licensed under the same MIT License as the code.

## 制作方式

下面按目前能核对到的来源如实记录。部分素材由 AI 生成后再修改。文件本身几乎没有 EXIF 或版权声明。

## 头像 `avatars/`

| 文件 | 来源（就目前资料） |
|---|---|
| claude.png、codex.png、deepseek.png、gemini.png、grokbot.png、openai.png、workbuddy.png | 制作记录不完整。与工作目录中的 `ai-avatars.zip`（时间约 2026-11-25）内容一致，没有生成脚本或元数据。 |
| eggbot.png | 制作记录不完整。不在上述 zip 中，未见生成记录。 |
| github.png | 由 OpenAI 图像模型 `gpt-image-2.6-sunburst` 于 2026-11-26 生成，参考了 workbuddy 头像和 GitHub 标识图。 |
| instabox.png | 同上模型于 2026-11-26 生成，参考了 workbuddy 头像。 |
| volcano.png | 同上模型于 2026-11-26 生成（v2），参考了其他头像和火山引擎风格标识图。 |

## 全身图与底图 `sprites/`

下列 PNG 均可在图像生成工作目录的 drafts 中找到对应文件（哈希一致）。其中标注「本地修图」的，是在模型输出之后又做了桌子/椅子等本地修改。

| 文件 | 来源（就目前资料） |
|---|---|
| grokbot.png、gemini.png、workbuddy.png | OpenAI `gpt-image-2.6-sunburst`，以对应头像为参考生成（2026-11-26）。 |
| github.png、instabox.png | 同上模型，以已采用的头像为参考生成（2026-11-26）。 |
| deepseek.png | 同上模型先生成，再做一次遮罩重绘（调整尾巴位置）。 |
| office-bg.png | 同上模型重绘的等距办公室底图（v3-a2）。生成时使用了布局示意图，以及一张第三方 Luma Harness 界面截图作为氛围参考。 |
| claude.png、codex.png、eggbot.png、openai.png、volcano.png | 先由同上模型生成全身图，再经本地修图（文件名含 deskfix/fix local）。 |

## 页面用压缩图 `web/assets/`

`web/assets/**/*.webp` 和 `web/assets/manifest.json` 由 `web/tools/build_assets.py` 从上述 PNG 裁剪、缩放、转码得到，版权与授权随原图，同样按 MIT 分发。

## 2026-12 Set A 正式静帧（Claude、DeepSeek、CODEX）

`web/assets/avatars/{claude,deepseek,codex}.webp` 与 `web/assets/sprites/{claude,deepseek,codex}-{seated,rest,walk}.webp` 是 2026-12 为公开看板重绘的正式静帧，不再由根目录 `avatars/`、`sprites/` 里的 v1.0.0 PNG 经 `build_assets.py` 生成。根目录这两处 PNG 仍是 v1.0.0 的官方原图，本版未改。

重绘时使用的头像参考图（各角色 `original-badge.png`）与仓库已公开的 `avatars/{claude,deepseek,codex}.png` 在转换为 RGBA 后逐像素一致。坐/走参考图是同批官方立绘的高分辨率 PNG。生成工具为项目所用的内置 `image_gen`。与上文 v1.0.0 原图已记录的 `gpt-image-2.6-sunburst` 不同，本批重绘的制作记录未记录底层模型 ID。成品静帧由官方 `build_assets.py` 的 `build_sprite` / `build_avatar` 从 192×180 源帧裁切转码：坐/歇来自 `frames/idle/00.png`，走来自 `frames/done/00.png`（单帧站姿，发布包内没有 8 帧循环条带）。版权人仍为 Lei Pei（2026），默认与代码同样按 MIT 授权。

本仓库**不收入** 8 帧坐姿/庆祝循环布，也不收入本地私人桌宠包或第三方桌宠素材。

## 未收入本仓库的图片

以下第三方或过程文件只出现在工作目录，没有复制进本发布包：

- 第三方界面截图（含 Luma Harness、带抖音号水印或内网地址的参考图、验收反馈图）
- GitHub Octocat 标识、火山引擎风格官方视觉
- 工作用联系表、预览拼图、zip 打包、验收截图、生成草稿和标注图

## 商标声明

角色设定和铭牌中出现的产品或公司名称，是各自所有者的商标。本项目是独立作品，与这些所有者无关联，也未经其认可或赞助。详见根目录 [README.md](README.md) 中的商标声明。
