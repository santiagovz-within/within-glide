'use client';
import Link from 'next/link';
import { ImagePlus } from 'lucide-react';
import { useChatStore } from '@/lib/stores/chatStore';
import styles from './ImageVideo.module.css';

export function UseImageReferenceButton({url,compact=false,onAdded}:{url:string;compact?:boolean;onAdded?:()=>void}) {
  return <Link href="/dashboard/image-video" title="Use as reference" aria-label="Use as reference"
    className={compact?styles.referenceAction:styles.mediaEditAction} onClick={event=>{
      event.stopPropagation();
      const store=useChatStore.getState();
      if(store.mode==='video')store.setReferenceImages([url,...store.referenceImages.slice(1)]);
      else store.addReferenceImage(url);
      onAdded?.();
    }}><ImagePlus size={15}/>{!compact&&'Use as reference'}</Link>;
}
