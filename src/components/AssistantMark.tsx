export function AssistantMark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" fill="none" aria-hidden="true">
      <path d="M21 5C12 5 5 10.8 5 18.8c0 4 1.9 7.3 5 9.9L8 35l9-3.2c1.2.2 2.6.3 4 .3 8.4 0 15-5.7 15-13.3C36 11 29.4 5 21 5Z"
        stroke="currentColor" strokeWidth="2.8" strokeLinejoin="round" />
      <path d="M13 18v3m5-7v10m5-12v10m5-6v3" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" />
    </svg>
  )
}
