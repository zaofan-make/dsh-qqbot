/**
 * 纯文本出口的图片占位（2026-12-06 · 审查 M1 · 隐私）。
 *
 * 背景：`sendMarkdown` 里图片上传失败时，`rewriteLocalMarkdownImages` 会留下本地路径；
 * 而 `hasMarkdownSyntax()` 认不出 `[MEDIA:image|D:\…]` ⇒ 落到 `bot.sendText` ⇒
 * **带用户名与目录树的绝对路径原样进群**。
 *
 * 修法不是复用 `stripMarkdownImagesForPlainText` —— 那个函数把本地路径输出成
 * `[MEDIA:image|D:\…]`（它下游的 `sendRichOutbound` 会解析这个标记），用在 `sendText` 上
 * 等于换了个写法继续泄漏。
 */
import { describe, expect, it } from 'vitest';
import {
  markdownImagesToPlainPlaceholder,
  stripMediaImageMarkers,
  stripMarkdownImagesForPlainText,
  localMarkdownImagesToMediaMarkers,
  normalizeMarkdownImages,
} from './md-media-rewrite.js';
import { parseOutbound, encodeMediaMarkerSource } from '../transport/rich-media.js';

describe('纯文本出口的图片占位（M1）', () => {
  it('各种本地路径写法都不会出现在输出里', () => {
    const srcs = ['D:\\pics\\a.png', 'D:/pics/a.png', 'file:///D:/pics/a.png', '\\\\nas\\share\\a.png'];
    for (const src of srcs) {
      const out = markdownImagesToPlainPlaceholder(`看图 ![猫](${src}) 谢谢`);
      expect(out, src).not.toMatch(/[A-Za-z]:[\\/]/);   // 盘符
      expect(out, src).not.toContain('pics');
      expect(out, src).not.toContain('share');
      expect(out, src).toContain('[图片');
    }
  });

  it('已经成形 / 漏出来的 [MEDIA:image|路径] 也折成 [图片]', () => {
    expect(markdownImagesToPlainPlaceholder('看图 [MEDIA:image|D:\\pics\\a.png] 谢谢'))
      .toBe('看图 [图片] 谢谢');
  });

  it('alt 里的尺寸注释被剥掉，只留名字', () => {
    expect(markdownImagesToPlainPlaceholder('![猫 #320px #640px](D:\\a.png)')).toBe('[图片：猫]');
  });

  it('没有 alt 时不留空括号', () => {
    expect(markdownImagesToPlainPlaceholder('![](D:\\a.png)')).toBe('[图片]');
  });

  it('反向断言：没有图片的正文一个字都不动', () => {
    const t = '今天晚饭吃什么？看这个 https://example.com/a 也行';
    expect(markdownImagesToPlainPlaceholder(t)).toBe(t);
  });

  it('alt 里带方括号的本地图也要折掉（M1b：`![猫[1]](路径)` 原来整段匹配不到）', () => {
    const out = markdownImagesToPlainPlaceholder('看图 ![猫[1]](D:\\Users\\Alice\\a.png) 谢谢');
    expect(out).not.toContain('Alice');
    expect(out).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(out).toContain('[图片');
  });

  it('含方括号与 `|` 的路径：生成端与 MEDIA_RE 无损往返还原原始路径，且清理出口不残留（CodeRabbit 第七轮 Minor）', () => {
    // ① 单层配对方括号：原样保留，MEDIA_RE 直接解析还原真实路径
    const pairedPath = 'D:\\pics\\[draft]\\a.png';
    const md1 = `![图](${pairedPath})`;
    const marker1 = localMarkdownImagesToMediaMarkers(md1);
    expect(marker1).toBe(`[MEDIA:image|${pairedPath}]`);
    expect(parseOutbound(marker1)).toEqual([{ type: 'media', kind: 'image', source: pairedPath }]);
    expect(markdownImagesToPlainPlaceholder(marker1)).toBe('[图片]');
    expect(stripMediaImageMarkers(`${marker1} ![成功](qqbot-media://ok)`)).toBe('[图片] ![成功](qqbot-media://ok)');

    // ② 未配对 `]` 与 `|` 与 `%20`：通过 qqbot-enc: 无损编码，MEDIA_RE 还原为原始路径，清理出口仍精确折为 [图片]
    const trickyPath = 'D:\\pics\\bad]name|1%20.png';
    const md2 = `![图](${trickyPath})`;
    for (const marker of [localMarkdownImagesToMediaMarkers(md2), stripMarkdownImagesForPlainText(md2)]) {
      expect(parseOutbound(marker)).toEqual([{ type: 'media', kind: 'image', source: trickyPath }]);
      expect(markdownImagesToPlainPlaceholder(marker)).toBe('[图片]');
      expect(stripMediaImageMarkers(marker)).toBe('[图片]');
    }

    // ③ 混合图片重建链路（CodeRabbit 第八轮 Major）：parseOutbound → 用 encodeMediaMarkerSource 重建 → 二次 parseOutbound，
    //    绝不因 `]` 截断把尾段路径当正文泄露
    const secretPath = 'D:/pics/bad]Users/Alice/secret.png';
    const firstPass = parseOutbound(localMarkdownImagesToMediaMarkers(`![图](${secretPath})`));
    expect(firstPass).toEqual([{ type: 'media', kind: 'image', source: secretPath }]);
    const rebuilt = firstPass
      .filter((s): s is { type: 'media'; kind: 'image'; source: string } => s.type === 'media')
      .map((s) => `[MEDIA:${s.kind}|${encodeMediaMarkerSource(s.source)}]`)
      .join('');
    const secondPass = parseOutbound(rebuilt);
    expect(secondPass).toEqual([{ type: 'media', kind: 'image', source: secretPath }]);
    expect(secondPass.some((s) => s.type === 'text')).toBe(false);

    // ④ 字面量 `enc:` 相对文件名不受影响；字面量 `qqbot-enc:` 前缀可自转义无损往返（CodeRabbit 第八轮 Minor）
    expect(encodeMediaMarkerSource('enc:photo.png')).toBe('enc:photo.png');
    expect(parseOutbound('[MEDIA:image|enc:photo.png]')).toEqual([{ type: 'media', kind: 'image', source: 'enc:photo.png' }]);
    const literalPrefixed = 'qqbot-enc:photo.png';
    expect(parseOutbound(`[MEDIA:image|${encodeMediaMarkerSource(literalPrefixed)}]`)).toEqual([
      { type: 'media', kind: 'image', source: literalPrefixed },
    ]);
  });

  it('含空格的 UNC 路径也不能漏（CodeRabbit：`[^)\\s]+` 匹配不到）', () => {
    const raw = '看图 ![图](\\\\nas\\Users\\Alice\\my pics\\a.png) 谢谢';
    for (const fn of [markdownImagesToPlainPlaceholder, stripMediaImageMarkers]) {
      const out = fn(raw);
      expect(out, fn.name).not.toContain('Alice');
      expect(out, fn.name).not.toContain('my pics');
      expect(out, fn.name).toContain('[图片');
    }
  });

  it('不吞后面的正文和**成功的图片**（CodeRabbit：贪到行尾的回归）', () => {
    const mixed = '[MEDIA:image|D:\\bad.png] ![成功](qqbot-media://ok)';

    // 纯文本出口：本来就不显示图，两张都折成文字 —— 关键是**不能把整段吞成空**
    const plain = markdownImagesToPlainPlaceholder(mixed);
    expect(plain).not.toContain('D:');
    expect(plain).toContain('[图片]');
    expect(plain).toContain('[图片：成功]');

    // md 出口：上传成功的那张必须**原样保留**（它能在卡片里真显示）
    const md = stripMediaImageMarkers(mixed);
    expect(md).not.toContain('D:');
    expect(md).toContain('[图片]');
    expect(md).toContain('![成功](qqbot-media://ok)');

    // 标记后面的普通正文也不能被吃掉
    expect(markdownImagesToPlainPlaceholder('[MEDIA:image|D:\\a.png] 见 [注]'))
      .toBe('[图片] 见 [注]');
  });

  it('alt 里的转义左方括号仍能匹配（CodeRabbit：`![数组 \\[1](路径)`）', () => {
    const out = markdownImagesToPlainPlaceholder('看图 ![数组 \\[1](D:\\Users\\Alice\\a.png) 谢谢');
    expect(out).not.toContain('Alice');
    expect(out).toContain('[图片');
  });
});

describe('md 出口的残余标记剥离（M1b）', () => {
  it('同一段里还有别的 markdown 语法时，裸标记也要剥掉（会走 md 通道）', () => {
    const out = stripMediaImageMarkers('**公告**\n[MEDIA:image|D:\\pics\\a.png]');
    expect(out).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(out).not.toContain('pics');
    expect(out).toContain('**公告**');          // 其它 markdown 语法一字不动
    expect(out).toContain('[图片]');
  });

  it('反向断言：**上传成功**的图片语法必须原样保留（否则图就没了）', () => {
    const ok = '看图 ![猫](qqbot-media://abc123) 谢谢';
    expect(stripMediaImageMarkers(ok)).toBe(ok);
  });

  it('反向断言：普通 http 图片语法也不动', () => {
    const ok = '![猫](https://example.com/a.png)';
    expect(stripMediaImageMarkers(ok)).toBe(ok);
  });

  it('路径里含配对圆括号时，生产侧与两个清理出口都能完整处理且不漏尾段（CodeRabbit 第五轮 Major）', () => {
    const raw = '看图 ![图](D:/pics/(old)/Users/Alice/a.png) 谢谢';

    // 生产侧能完整识别并转为 MEDIA 标记
    const media = localMarkdownImagesToMediaMarkers(raw);
    expect(media).toBe('看图 [MEDIA:image|D:/pics/(old)/Users/Alice/a.png] 谢谢');

    // 纯文本出口与 md 出口均不泄漏 Alice / a.png / 残留右括号
    expect(markdownImagesToPlainPlaceholder(raw)).toBe('看图 [图片：图] 谢谢');
    expect(stripMediaImageMarkers(raw)).toBe('看图 [图片：图] 谢谢');

    // 同一行多张带配对括号的图 + 普通括号正文：不跨图吞字、保留正文括号
    const multi = '前(注) ![一](D:/pics/(v1)/a.png) 中间(留着) ![二](https://example.com/img_(2).png) ![三](qqbot-media://ok_(1)) 后';
    expect(markdownImagesToPlainPlaceholder(multi)).toBe('前(注) [图片：一] 中间(留着) [图片：二] [图片：三] 后');
    expect(stripMediaImageMarkers(multi)).toBe(
      '前(注) [图片：一] 中间(留着) ![二](https://example.com/img_(2).png) ![三](qqbot-media://ok_(1)) 后',
    );
  });

  it('alt 正则与目标正则防 ReDoS：大量反斜杠与未闭合空格/换行均线性时间返回（CodeRabbit 第五/六/七轮 Major）', () => {
    const evilAlt = '![' + '\\'.repeat(64) + '未闭合正文';
    const evilParen = '![图](' + '(a)'.repeat(64) + '未闭合路径';
    const evilSpaces = '![图](' + ' '.repeat(2048);
    const evilNewlines = '![图](' + '\n'.repeat(2048);
    const evilSpacesWord = '![图](' + ' '.repeat(1024) + 'a' + ' '.repeat(1024);
    const t0 = Date.now();
    for (const s of [evilAlt, evilParen, evilSpaces, evilNewlines, evilSpacesWord]) {
      expect(localMarkdownImagesToMediaMarkers(s)).toBe(s);
      expect(stripMarkdownImagesForPlainText(s)).toBe(s.trim());
      expect(markdownImagesToPlainPlaceholder(s)).toBe(s);
      expect(stripMediaImageMarkers(s)).toBe(s);
    }
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it('兼容 `(` 后换行及路径内 U+00A0 不间断空格，防止本地路径绕过扫描与清理（CodeRabbit 第七轮 Major）', () => {
    const withNewline = '看图 ![图](\n  D:/Users/Alice/a.png) 谢谢';
    expect(localMarkdownImagesToMediaMarkers(withNewline)).toBe('看图 [MEDIA:image|D:/Users/Alice/a.png] 谢谢');
    expect(markdownImagesToPlainPlaceholder(withNewline)).toBe('看图 [图片：图] 谢谢');
    expect(stripMediaImageMarkers(withNewline)).toBe('看图 [图片：图] 谢谢');

    const withNbsp = '看图 ![图](D:/Users/Alice/my\u00a0photo.png) 谢谢';
    expect(localMarkdownImagesToMediaMarkers(withNbsp)).toBe('看图 [MEDIA:image|D:/Users/Alice/my\u00a0photo.png] 谢谢');
    expect(markdownImagesToPlainPlaceholder(withNbsp)).toBe('看图 [图片：图] 谢谢');
    expect(stripMediaImageMarkers(withNbsp)).toBe('看图 [图片：图] 谢谢');
  });

  it('尖括号目标 + 尾部标题组合正确识别，外链与成功图不被误剥（CodeRabbit 第六轮 Minor）', () => {
    expect(localMarkdownImagesToMediaMarkers('![图](<D:/pics/(old)/a.png> "标题")'))
      .toBe('[MEDIA:image|D:/pics/(old)/a.png]');

    const httpWithTitle = '![外链](<https://example.com/a.png> "标题")';
    const mediaWithTitle = '![成功](<qqbot-media://image/v1/ok> "标题")';
    expect(stripMediaImageMarkers(httpWithTitle)).toBe(httpWithTitle);
    expect(stripMediaImageMarkers(mediaWithTitle)).toBe(mediaWithTitle);
    expect(stripMediaImageMarkers('![本地](<D:/pics/a.png> "标题")')).toBe('[图片：本地]');
  });

  it('alt 本身含本地路径形态时，占位符一并剥离路径（CodeRabbit 第六轮 Minor & PR #127）', () => {
    expect(markdownImagesToPlainPlaceholder('![C:\\Users\\Alice\\a.png](https://example.com/a.png)')).toBe('[图片]');
    expect(markdownImagesToPlainPlaceholder('![/Users/alice/secret.png](D:/a.png)')).toBe('[图片]');
    expect(stripMediaImageMarkers('![D:/Users/Alice/a.png](D:/Users/Alice/a.png)')).toBe('[图片]');
    expect(markdownImagesToPlainPlaceholder('![原图：D:/Users/Alice/secret.png](D:/a.png)')).toBe('[图片]');
    expect(stripMediaImageMarkers('![path=D:/Users/Alice/secret.png](D:/a.png)')).toBe('[图片]');
    expect(markdownImagesToPlainPlaceholder('![猫](D:/a.png)')).toBe('[图片：猫]');
  });

  it('闭合 `)` 前含换行或 U+00A0 空白时仍命中共享正则，且线性时间返回（PR #127 Major）', () => {
    const trailingNl = '看图 ![图](D:/Users/Alice/a.png\n) 谢谢';
    const trailingNbsp = '看图 ![图](D:/Users/Alice/a.png\u00a0) 谢谢';
    for (const s of [trailingNl, trailingNbsp]) {
      expect(localMarkdownImagesToMediaMarkers(s)).toBe('看图 [MEDIA:image|D:/Users/Alice/a.png] 谢谢');
      expect(markdownImagesToPlainPlaceholder(s)).toBe('看图 [图片：图] 谢谢');
      expect(stripMediaImageMarkers(s)).toBe('看图 [图片：图] 谢谢');
    }

    const okMedia = '![成功](qqbot-media://ok\n)';
    const okHttp = '![外链](https://example.com/a.png\u00a0)';
    expect(stripMediaImageMarkers(okMedia)).toBe(okMedia);
    expect(stripMediaImageMarkers(okHttp)).toBe(okHttp);

    const evilTail = '![图](D:/a.png' + '\n'.repeat(2048) + '\u00a0'.repeat(2048);
    const t0 = Date.now();
    expect(localMarkdownImagesToMediaMarkers(evilTail)).toBe(evilTail);
    expect(markdownImagesToPlainPlaceholder(evilTail)).toBe(evilTail);
    expect(stripMediaImageMarkers(evilTail)).toBe(evilTail);
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it('normalizeMarkdownImages 仅剥折行（LF/CRLF/CR）与缩进，保留本地路径内部空格，且长空格段线性耗时（PR #127）', () => {
    expect(normalizeMarkdownImages('![图](D:/my pics/a.png)')).toBe('![图](D:/my pics/a.png)');
    expect(normalizeMarkdownImages('![图](qqbot-media://abc\n  def)')).toBe('![图](qqbot-media://abcdef)');
    expect(normalizeMarkdownImages('![图](D:/my pics/\r\n  a.png)')).toBe('![图](D:/my pics/a.png)');
    const crNormalized = normalizeMarkdownImages('![图](D:/Users/Alice/\r  my pics/a.png)');
    expect(crNormalized).toBe('![图](D:/Users/Alice/my pics/a.png)');
    // 清理后能被共享 IMG_RE 正常命中，不泄漏本地路径
    expect(markdownImagesToPlainPlaceholder(crNormalized)).toBe('[图片：图]');
    expect(stripMediaImageMarkers(crNormalized)).toBe('[图片：图]');

    // 无换行长空格段：必须线性返回，绝不出现平方级回溯阻塞出站
    const longSpaces = `![图](D:/a${' '.repeat(50_000)}b.png)`;
    const t0 = Date.now();
    const out = normalizeMarkdownImages(longSpaces);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(out).toBe(longSpaces);
  });
});
