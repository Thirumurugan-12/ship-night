/** Numbers, versions, times and money written out to be read aloud. */

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

/** 0 → `zero`, 81 → `eighty-one`, 1205 → `one thousand two hundred and five`. */
export function numberWords(value: number): string {
  const n = Math.round(Math.abs(value));
  if (n < 20) {
    return ONES[n] as string;
  }
  if (n < 100) {
    const rest = n % 10;
    return `${TENS[Math.floor(n / 10)]}${rest === 0 ? '' : `-${ONES[rest]}`}`;
  }
  if (n < 1000) {
    const rest = n % 100;
    return `${ONES[Math.floor(n / 100)]} hundred${rest === 0 ? '' : ` and ${numberWords(rest)}`}`;
  }
  if (n < 1_000_000) {
    const rest = n % 1000;
    const joiner = rest === 0 ? '' : rest < 100 ? ' and ' : ' ';
    return `${numberWords(Math.floor(n / 1000))} thousand${rest === 0 ? '' : `${joiner}${numberWords(rest)}`}`;
  }
  return 'more than a million';
}

/** `2.0.0` → `two point oh point oh`. */
export function spokenVersion(version: string): string {
  return version
    .replace(/^v/, '')
    .split(/[.+-]/)
    .slice(0, 3)
    .map((part, index) => (part === '0' && index > 0 ? 'oh' : numberWords(Number(part) || 0)))
    .join(' point ');
}

/** `12:54` → `twelve fifty-four`, `15:05` → `fifteen oh five`, `09:00` → `nine hundred`. */
export function spokenClock(iso: string): string {
  const hours = Number(iso.slice(11, 13));
  const minutes = Number(iso.slice(14, 16));
  if (minutes === 0) {
    return `${numberWords(hours)} hundred`;
  }
  return `${numberWords(hours)} ${minutes < 10 ? `oh ${numberWords(minutes)}` : numberWords(minutes)}`;
}

/** Rounded to minutes (seconds under a minute): `fifty-five minutes`, `two hours and five minutes`. */
export function spokenDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) {
    return `${numberWords(seconds)} ${seconds === 1 ? 'second' : 'seconds'}`;
  }
  const minutes = Math.round(seconds / 60);
  const unit = (n: number, word: string): string => `${numberWords(n)} ${n === 1 ? word : `${word}s`}`;
  if (minutes < 60) {
    return unit(minutes, 'minute');
  }
  const rest = minutes % 60;
  return rest === 0 ? unit(Math.floor(minutes / 60), 'hour') : `${unit(Math.floor(minutes / 60), 'hour')} and ${unit(rest, 'minute')}`;
}

/** `1.276` → `one dollar twenty-eight`, `0.5` → `fifty cents`. */
export function spokenUsd(amount: number): string {
  const cents = Math.round(amount * 100);
  const dollars = Math.floor(cents / 100);
  const rest = cents % 100;
  if (dollars === 0) {
    return `${numberWords(rest)} ${rest === 1 ? 'cent' : 'cents'}`;
  }
  const head = `${numberWords(dollars)} ${dollars === 1 ? 'dollar' : 'dollars'}`;
  return rest === 0 ? head : `${head} ${numberWords(rest)}`;
}

export function countWords(text: string): number {
  return text.split(/\s+/).filter((word) => word !== '').length;
}
