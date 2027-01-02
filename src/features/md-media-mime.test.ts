import { describe, expect, it } from 'vitest';
import { detectMarkdownImageMime } from './md-media.js';
import { rewriteLocalMarkdownImagesToFileUrls } from '../im-bridge/sender.js';

describe('detectMarkdownImageMime（magic bytes 嗅探）', () => {
  it('准确识别 PNG / JPEG / GIF / WebP 魔数，拒绝未知格式', () => {
    expect(detectMarkdownImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png');
    expect(detectMarkdownImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectMarkdownImageMime(Buffer.from('GIF89a'))).toBe('image/gif');
    expect(detectMarkdownImageMime(Buffer.from('RIFF\x00\x00\x00\x00WEBP'))).toBe('image/webp');
    expect(detectMarkdownImageMime(Buffer.from('BM\x00\x00\x00\x00\x00\x00\x00\x00'))).toBeNull();
  });
});

describe('rewriteLocalMarkdownImagesToFileUrls（飞书/TG 官方 IM Markdown 图文同发）', () => {
  it('将存在的本地绝对路径转为 file:// URL，远程 URL 与不存在的路径原样保留', () => {
    const out = rewriteLocalMarkdownImagesToFileUrls(
      '看这张图：\n![封面](D:\\pics\\cover.png)\n![网图](https://example.com/a.jpg)\n![缺失](D:\\pics\\missing.png)',
      (p) => p.toLowerCase().endsWith('cover.png'),
    );
    expect(out).toContain('![封面](file:///');
    expect(out).toContain('cover.png)');
    expect(out).toContain('![网图](https://example.com/a.jpg)');
    expect(out).toContain('![缺失](D:\\pics\\missing.png)');
  });
});
