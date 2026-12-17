import { useEffect, useRef, useState } from "react";

export function PinnedImagePreview({ source, title, zoom, rotation, onLoaded, onError }: {
  source: string; title: string; zoom: number; rotation: number;
  onLoaded: () => void; onError: () => void;
}) {
  const areaRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [area, setArea] = useState({ width: 800, height: 600 });
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const image = imageRef.current;
    // A cached image can finish before React attaches its load listener.
    if (image?.complete) {
      if (image.naturalWidth) {
        setSize({ width: image.naturalWidth, height: image.naturalHeight });
        onLoaded();
      } else onError();
    }
  }, [source, onLoaded, onError]);
  useEffect(() => {
    const element = areaRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setArea({ width: element.clientWidth, height: element.clientHeight }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const rotated = rotation % 180 !== 0;
  const width = rotated ? size.height : size.width;
  const height = rotated ? size.width : size.height;
  const scale = Math.min(1, (area.width - 32) / (width || 1), (area.height - 32) / (height || 1)) * zoom;
  return <div ref={areaRef} className="pinned-resource-preview__image-area">
    <div className="pinned-resource-preview__image-canvas" style={{ width: Math.max(area.width, width * scale + 32), height: Math.max(area.height, height * scale + 32) }}>
      <img ref={imageRef} src={source} alt={title} referrerPolicy="no-referrer" draggable={false} loading="eager"
        style={{ width: size.width ? size.width * scale : undefined, height: size.height ? size.height * scale : undefined, transform: `rotate(${rotation}deg)`, opacity: size.width ? 1 : 0 }}
        onLoad={(event) => { setSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight }); onLoaded(); }} onError={onError} />
    </div>
  </div>;
}
