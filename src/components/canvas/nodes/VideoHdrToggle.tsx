import { cn } from '@/lib/utils/cn';
import glass from './ImageGenerationGlass.module.css';

interface VideoHdrToggleProps {
  enabled: boolean;
  available: boolean;
  disabled: boolean;
  onChange: (enabled: boolean) => void;
  className?: string;
}

export function VideoHdrToggle({ enabled, available, disabled, onChange, className }: VideoHdrToggleProps) {
  return (
    <div className={className ?? glass.rowBetween}>
      <span className={className ? undefined : glass.microLabel}>HDR{!available && ' · Requires 4K'}</span>
      <button type="button" aria-label="HDR" aria-pressed={enabled} disabled={!available || disabled}
        title={available ? 'Generate high dynamic range video at a higher cost' : 'Select 4K resolution to enable HDR'}
        onClick={() => onChange(!enabled)}
        className={cn(glass.glassSurface, glass.switch, enabled && glass.switchOn, 'nodrag disabled:cursor-not-allowed disabled:opacity-50')}>
        <span className={cn(glass.glassContent, glass.switchKnob)} />
      </button>
    </div>
  );
}
