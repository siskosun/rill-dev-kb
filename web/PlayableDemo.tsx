import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { normalizeImagePath } from '@rspress/core/runtime';
import './PlayableDemo.css';

export interface PlayableDemoProps {
  slug: string;
  title: string;
  description: string;
  controlsHint?: string;
  aspectRatio?: string;
}

export default function PlayableDemo({
  slug,
  title,
  description,
  controlsHint,
  aspectRatio = '16 / 9',
}: PlayableDemoProps) {
  const [running, setRunning] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const demoUrl = normalizeImagePath(`/demos/${slug}/index.html`);

  useEffect(() => {
    if (running) {
      iframeRef.current?.focus();
    }
  }, [running]);

  return (
    <section className="rill-playable" aria-label={`${title} 可玩示例`}>
      <div
        className="rill-playable__stage"
        style={{ '--rill-aspect': aspectRatio } as CSSProperties}
      >
        {running ? (
          <iframe
            ref={iframeRef}
            src={demoUrl}
            title={`${title}（Phaser 可玩示例）`}
            width={1280}
            height={720}
            loading="lazy"
            allow="autoplay; fullscreen; gamepad"
            className="rill-playable__iframe"
          />
        ) : (
          <div className="rill-playable__poster">
            <p className="rill-playable__badge">Phaser 4 + TypeScript</p>
            <h3>{title}</h3>
            <p>{description}</p>
            <button type="button" className="rill-playable__start" onClick={() => setRunning(true)}>
              运行可玩示例
            </button>
            {controlsHint ? <p className="rill-playable__hint">{controlsHint}</p> : null}
          </div>
        )}
      </div>
      <div className="rill-playable__bar">
        <span className="rill-playable__status">
          {running ? '运行中（点击画布确保键盘焦点在示例内）' : '按需加载：点击后才会创建画布与 WebGL 上下文'}
        </span>
        <span className="rill-playable__actions">
          {running ? (
            <button type="button" onClick={() => setRunning(false)}>
              停止并释放画布
            </button>
          ) : null}
          <a href={demoUrl} target="_blank" rel="noreferrer">
            在新标签页打开
          </a>
        </span>
      </div>
    </section>
  );
}
