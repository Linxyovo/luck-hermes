export function Mark({ size = 30 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role="img"
      aria-label="Luck Hermes"
      className="brandMarkSvg"
    >
      <circle cx="16" cy="16" r="15" fill="#E11D48" />
      <g transform="translate(16 16) rotate(12)">
        <path
          d="M-11.2 0 C-2.0 -1.3 -1.6 -1.5 0 -11.6 C1.5 -1.5 1.9 -1.1 11.2 0 C1.9 1.2 1.5 1.5 0 11.6 C-1.6 1.5 -2.0 1.3 -11.2 0Z"
          fill="#FFFFFF"
        />
        <path
          d="M-8.6 -2.8 A9.1 9.1 0 0 1 -2.8 -8.6 M2.8 8.6 A9.1 9.1 0 0 0 8.6 2.8"
          stroke="#FFFFFF"
          fill="none"
          strokeWidth="1.45"
          strokeLinecap="round"
        />
      </g>
    </svg>
  )
}

export function Orbit() {
  return (
    <div className="orbit" aria-hidden>
      <Mark size={92} />
    </div>
  )
}
