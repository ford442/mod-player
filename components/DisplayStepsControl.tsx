import { cn } from '../utils/cn';
import { DISPLAY_STEPS_OPTIONS, parseDisplaySteps, type DisplaySteps } from '../utils/displaySteps';

const STEPS_HELP =
  'Pattern rows the visualizer shows at once. Patterns longer than this are shown a page at a time, '
  + 'following the playhead; shorter ones are shown whole. 64 shows a whole standard pattern.';

export interface DisplayStepsControlProps {
  value: DisplaySteps;
  onChange: (steps: DisplaySteps) => void;
  isDarkMode: boolean;
  /** The shader on screen keeps its own row view (`displayStepsPaging: false`). */
  disabled?: boolean;
}

/** Segmented 16 / 32 / 64 / 128 / 256 picker for the toolbar (utils/displaySteps.ts). */
export function DisplayStepsControl({ value, onChange, isDarkMode, disabled = false }: DisplayStepsControlProps) {
  return (
    <div
      role="radiogroup"
      aria-label="Display steps"
      data-display-steps={value}
      title={disabled ? 'This shader shows its own fixed row view; display steps do not apply' : STEPS_HELP}
      className={cn('flex items-center gap-1', disabled && 'opacity-50')}
    >
      <span className={cn('text-[10px] font-mono uppercase tracking-wider', isDarkMode ? 'text-gray-400' : 'text-gray-600')}>
        Steps
      </span>
      <div className={cn('flex overflow-hidden rounded border', isDarkMode ? 'border-gray-600' : 'border-gray-300')}>
        {DISPLAY_STEPS_OPTIONS.map((option) => {
          const selected = option === value;
          return (
            <button
              key={option}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              data-steps-option={option}
              onClick={() => onChange(option)}
              className={cn(
                'px-2 py-1 text-xs font-mono transition-colors',
                disabled && 'cursor-not-allowed',
                selected
                  ? 'bg-cyan-700 text-white'
                  : isDarkMode
                    ? 'bg-gray-800 text-gray-300 hover:bg-gray-700 hover:text-white'
                    : 'bg-white text-gray-700 hover:bg-gray-50',
              )}
            >
              {option}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Compact dropdown drawn over the canvas of the horizontal step shaders (v0.21 / v0.39 / v0.40). */
export function DisplayStepsOverlaySelect({ value, onChange }: Pick<DisplayStepsControlProps, 'value' | 'onChange'>) {
  return (
    <select
      aria-label="Display steps"
      title={STEPS_HELP}
      value={value}
      onChange={(e) => {
        const steps = parseDisplaySteps(e.target.value);
        if (steps !== null) onChange(steps);
      }}
      className="absolute top-2 left-36 px-2 py-1 bg-[#222] text-xs font-mono text-gray-400 border border-[#444] rounded hover:bg-[#333] hover:text-white transition-colors cursor-pointer"
    >
      {DISPLAY_STEPS_OPTIONS.map((option) => (
        <option key={option} value={option}>{`[${option} STEPS]`}</option>
      ))}
    </select>
  );
}
