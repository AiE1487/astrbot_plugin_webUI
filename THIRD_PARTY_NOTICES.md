# 第三方组件许可声明（Third-Party Notices）

`astrbot_plugin_webui` 本身以 MIT 许可发布（见 [LICENSE](LICENSE)）。插件随发布包
**本地分发**以下第三方组件（均未修改其字节，只做了文件子集裁剪），各组件保留其
原始许可；本文件汇总其版权与许可信息。

> 本文件不改变各第三方组件自身的许可条款；若本文件与组件原始许可文本有出入，
> 以随附的原始许可文本为准。

---

## 1. KaTeX 0.19.6（含 contrib/mhchem）

- **组件**：KaTeX 0.19.6 与 contrib 插件 mhchem（`katex.min.js`、`mhchem.min.js`、
  `katex.min.css` 及 20 个 woff2 数学字体）
- **用途**：离线渲染 LaTeX 数学公式与 mhchem 化学式（`\ce{}` / `\pu{}`）
- **本地路径**：`views/chat/vendor/katex/`（逐文件字节数与 sha256 见
  `views/chat/vendor/katex/VENDOR.json`；许可文本见
  `views/chat/vendor/katex/LICENSE`）
- **来源**：`https://registry.npmjs.org/katex/-/katex-0.19.6.tgz`
- **许可**：MIT License
- **版权**：Copyright (c) 2013-2020 Khan Academy and other contributors

### KaTeX 完整许可文本（MIT）

```text
The MIT License (MIT)

Copyright (c) 2013-2020 Khan Academy and other contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. Barlow Condensed（@fontsource/barlow-condensed 6.0.2）

- **组件**：Barlow Condensed latin 子集 woff2（字重 700 / 800 / 900）
- **用途**：界面标题与标签字体
- **本地路径**：`views/chat/assets/fonts/barlow-condensed-*.woff2`
  （逐文件校验见 `views/chat/assets/fonts/FONTS.json`）
- **来源**：`https://registry.npmjs.org/@fontsource/barlow-condensed/-/barlow-condensed-6.0.2.tgz`
- **许可**：SIL Open Font License 1.1（OFL-1.1）
- **版权**：Copyright 2017 The Barlow Project Authors (https://github.com/jpt/barlow)
- **完整许可文本**：`views/chat/assets/fonts/LICENSE-BarlowCondensed.txt`

## 3. JetBrains Mono（@fontsource/jetbrains-mono 6.0.2）

- **组件**：JetBrains Mono latin 子集 woff2（字重 400 / 500 / 700）
- **用途**：界面等宽标签与代码字体
- **本地路径**：`views/chat/assets/fonts/jetbrains-mono-*.woff2`
  （逐文件校验见 `views/chat/assets/fonts/FONTS.json`）
- **来源**：`https://registry.npmjs.org/@fontsource/jetbrains-mono/-/jetbrains-mono-6.0.2.tgz`
- **许可**：SIL Open Font License 1.1（OFL-1.1）
- **版权**：Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono)
- **完整许可文本**：`views/chat/assets/fonts/LICENSE-JetBrainsMono.txt`

### SIL Open Font License 1.1 全文（两款字体共用文本）

以下为 OFL 1.1 许可全文（与 `LICENSE-BarlowCondensed.txt` /
`LICENSE-JetBrainsMono.txt` 中的许可正文一致；版权行见上文各自条目）。

```text
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded, 
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```
