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
import { markdownImagesToPlainPlaceholder, stripMediaImageMarkers, localMarkdownImagesToMediaMarkers } from './md-media-rewrite.js';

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

  it('路径里带 `]` 的畸形标记**靠生成侧杜绝**（剥除侧不猜边界）', () => {
    // 剥除侧用非贪婪（保住正文与成功图片），所以"路径含 ]"这种畸形标记无法从纯文本可靠识别；
    // 防线放在**生成侧**：转成标记时就把路径里的 `]`、`|` 去掉，标记体永远不含定界符。
    const md = '![图](D:\\pics\\[draft]\\a.png)';
    const out = localMarkdownImagesToMediaMarkers(md);
    const m = /\[MEDIA:image\|([^\]]*)\]/.exec(out);
    expect(m, '必须生成标准标记').not.toBeNull();
    expect(m![1]).not.toContain(']');     // ← 标记体里不能有定界符
    expect(m![1]).not.toContain('|');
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
});
