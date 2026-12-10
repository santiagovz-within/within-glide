import { downloadAllFromUrls, downloadFromUrl } from './download';

export async function imageDownloadUrls(urls: string[]): Promise<string[]> {
  const response = await fetch('/api/media/image-downloads', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls }) });
  if (!response.ok) throw new Error('Could not load the original files. Please retry the download.');
  return (await response.json()).urls;
}
export async function downloadGeneratedImage(url: string, filename?: string) {
  try { await downloadFromUrl((await imageDownloadUrls([url]))[0], filename); }
  catch (error) { window.alert(error instanceof Error ? error.message : 'Download failed. Please try again.'); }
}
export async function downloadGeneratedImages(urls: string[], prefix: string) {
  await downloadAllFromUrls(await imageDownloadUrls(urls), prefix);
}
