'use client';

import type { ImageEditorAsset, ImageEditorVersion } from './types';

/** Preserves the full image's aspect ratio; crop coordinates are percentages. */
export function EditorImage({ asset, version, className, crop }: {
  asset: ImageEditorAsset; version: ImageEditorVersion; className?: string;
  crop?: { x: number; y: number; width: number; height: number };
}) {
  const width = asset.width ?? 1000;
  const height = asset.height ?? 1000;
  return <svg className={className} viewBox={crop ? `${crop.x / 100 * width} ${crop.y / 100 * height} ${crop.width / 100 * width} ${crop.height / 100 * height}` : `0 0 ${width} ${height}`}
    role="img" aria-label={`${asset.title} · ${version.label}`} style={{ display: 'block', width: '100%', height: '100%', isolation: 'isolate' }}>
    <image href={version.imageUrl} width={width} height={height} preserveAspectRatio="xMidYMid meet" />
    {asset.objects.filter(object => version.colors[object.id]).map(object =>
      <path key={object.id} d={object.outline} transform={`scale(${width / 1000} ${height / 1000})`} fill={version.colors[object.id]} opacity="0.68" style={{ mixBlendMode: 'color' }} />)}
  </svg>;
}
