'use client';

import { useEffect, useMemo, useState } from 'react';
import { Drawer } from './drawer';
import { copyToClipboard } from '@/lib/clipboard';
import { formatTime } from '@/lib/utils';
import { useToast } from './toast';

function localOnly(host: string) {
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || host === '0.0.0.0' || host.startsWith('127.');
}

export function HandoffPanel({ path, position, onClose }: { path: string; position: number; onClose: () => void }) {
  const { toast } = useToast();
  const needsAddress = localOnly(location.hostname);
  const [address, setAddress] = useState(needsAddress ? '' : location.origin);
  const link = useMemo(() => {
    try {
      const url = new URL(address);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || localOnly(url.hostname)) return '';
      return new URL(path, url.origin).href;
    } catch { return ''; }
  }, [address, path]);
  const [image, setImage] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setImage('');
    setFailed(false);
    if (link) void import('qrcode-generator').then(({ default: qr }) => {
      if (!active) return;
      const code = qr(0, 'M');
      code.addData(link);
      code.make();
      setImage(code.createDataURL(6, 24));
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [link]);

  return <Drawer open onClose={onClose} title="扫码接着看" mobileSheet>
    <div className="space-y-4">
      <p className="text-sm text-muted">用手机打开链接，将从 {formatTime(position)} 继续播放。</p>
      {needsAddress && <label className="block text-sm">手机可访问的本站地址
        <input className="input mt-2 w-full" type="url" value={address}
          placeholder="例如 http://192.168.1.10:8080" onChange={e => setAddress(e.target.value)} />
        <span className="mt-2 block text-xs text-muted">本机地址仅电脑可用。请填写同一部署的局域网地址或域名。</span>
      </label>}
      {image && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={image} alt="手机续播二维码" className="mx-auto w-64 max-w-full" style={{ imageRendering: 'pixelated' }} />
      )}
      {failed && <p className="text-sm text-muted">二维码生成失败，可以复制接力链接。</p>}
      {link && <><input aria-label="接力链接" className="input w-full text-xs" value={link} readOnly onFocus={e => e.target.select()} />
        <button className="btn-primary" onClick={async () => {
          const ok = await copyToClipboard(link);
          toast(ok ? '接力链接已复制' : '请选中链接手动复制', ok ? 'success' : 'info');
        }}>复制接力链接</button></>}
    </div>
  </Drawer>;
}
