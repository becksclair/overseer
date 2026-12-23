const BOLT = "M13 2 4.5 13.5H11L10 22l9-12h-6.6z";

/** A full bolt for Ultrafast, a half-filled one for Priority and none for the standard speed. */
export function SpeedBolt({ speed }: { speed: string | undefined }) {
  if (speed !== "ultrafast" && speed !== "priority") return null;
  const label = speed === "ultrafast" ? "Ultrafast" : "Priority";
  return (
    <>
      {/* Keeps the spoken name as two words. */}{" "}
      <svg className="ui-speed-bolt" viewBox="0 0 24 24" role="img" aria-label={label}>
        <path d={BOLT} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        {/* The lower half stays filled, like a battery at half charge. */}
        <path
          d={BOLT}
          fill="currentColor"
          style={speed === "priority" ? { clipPath: "inset(50% 0 0 0)" } : undefined}
        />
      </svg>
    </>
  );
}
