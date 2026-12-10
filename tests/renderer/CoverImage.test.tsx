// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import CoverImage from '../../src/renderer/src/components/CoverImage';

beforeEach(() => {
  cleanup();
});

describe('CoverImage — 封面回退', () => {
  it('无 src 时显示占位图标', () => {
    const view = render(<CoverImage alt="歌单封面" />);
    expect(view.queryByRole('img')).toBeNull();
    expect(view.getByText('queue_music')).toBeTruthy();
  });

  it('加载失败时回退占位图标', () => {
    const view = render(<CoverImage src="https://x.example/cover.jpg" alt="歌单封面" />);
    const img = view.getByRole('img');
    fireEvent.error(img);
    expect(view.queryByRole('img')).toBeNull();
    expect(view.getByText('queue_music')).toBeTruthy();
  });

  it('src 变化后失败态重置，重新显示图片', () => {
    const view = render(<CoverImage src="https://x.example/bad.jpg" alt="歌单封面" />);
    fireEvent.error(view.getByRole('img'));
    expect(view.queryByRole('img')).toBeNull();

    view.rerender(<CoverImage src="https://x.example/good.jpg" alt="歌单封面" />);
    expect(view.getByRole('img')).toBeTruthy();
    expect(view.queryByText('queue_music')).toBeNull();
  });

  it('http 封面升级为 https', () => {
    const view = render(<CoverImage src="http://x.example/cover.jpg" alt="歌单封面" />);
    expect(view.getByRole('img').getAttribute('src')).toBe('https://x.example/cover.jpg');
  });

  it('https 封面原样透出，自定义回退图标可用', () => {
    const view = render(
      <CoverImage src="https://x.example/cover.jpg" alt="歌曲封面" fallbackIcon="music_note" />,
    );
    expect(view.getByRole('img').getAttribute('src')).toBe('https://x.example/cover.jpg');
    const empty = render(<CoverImage alt="歌曲封面" fallbackIcon="music_note" />);
    expect(empty.getByText('music_note')).toBeTruthy();
  });
});
