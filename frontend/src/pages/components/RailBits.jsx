import filterIcon from "/icons/JJ_Icon_Filter.svg";
import chevronRightIcon from "/icons/JJ_Icon_Chevron_Right.svg";

// Bits shared by the explorer filter rails. On phones an open rail slides over
// the content (.rail-panel in index.css) with RailScrim behind it, instead of
// squeezing the table into whatever is left beside 250px of filters.

const INK = { filter: "url(#jj-ink-tint)" };
const GRAY = { filter: "url(#jj-gray-tint)" };

export function RailStrip({ count = 0, onOpen }) {
  return (
    <div className="w-10 flex-shrink-0 bg-white border-r border-jj-gray-02 flex flex-col items-center pt-3 gap-2">
      <button onClick={onOpen} title="Expand filters" aria-label="Expand filters" className="relative p-1.5 rounded hover:bg-jj-gray-01">
        <img src={filterIcon} alt="" className="w-[13px] h-[13px]" style={INK} />
        {count > 0 && (
          <span className="absolute -top-1 -right-1 inline-flex items-center justify-center min-w-[15px] h-[15px] px-0.5 rounded-full bg-jj-red text-white text-[9px] font-medium">{count}</span>
        )}
      </button>
    </div>
  );
}

export function RailCollapseButton({ onClick }) {
  return (
    <button onClick={onClick} title="Collapse filters" aria-label="Collapse filters" className="p-1 rounded hover:bg-jj-gray-01 flex-shrink-0">
      <img src={chevronRightIcon} alt="" className="w-2.5 h-2.5 rotate-180" style={GRAY} />
    </button>
  );
}

// Only shows on phones (see .rail-scrim); tapping it closes the rail.
export function RailScrim({ onClose }) {
  return <button type="button" className="rail-scrim" aria-label="Close filters" onClick={onClose} />;
}
