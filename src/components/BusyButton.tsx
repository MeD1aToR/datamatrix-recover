import type { ButtonHTMLAttributes, ReactNode } from 'react';

/**
 * Кнопка с индикатором занятости.
 *
 * Пока идёт работа, кнопка показывает спиннер и не нажимается: видно, что
 * приложение занято, и второе нажатие не запустит копию той же работы.
 */
interface BusyButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Идёт ли работа. */
  busy?: boolean;
  /** Текст во время работы; без него остаётся прежний. */
  busyText?: string;
  /** Содержимое кнопки. */
  children: ReactNode;
}

export default function BusyButton({
  busy = false,
  busyText,
  children,
  className,
  disabled,
  ...rest
}: BusyButtonProps) {
  const classes = [className ?? 'btn', busy ? 'busy' : ''].filter(Boolean).join(' ');
  return (
    <button
      {...rest}
      className={classes}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
    >
      {busy && <span className="spinner" aria-hidden="true" />}
      <span>{busy && busyText ? busyText : children}</span>
    </button>
  );
}
