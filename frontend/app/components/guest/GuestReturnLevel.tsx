import { GuestLevelMeter } from "./GuestLevelMeter";
import { tr } from "./guestI18n";

// The level of the studio sound the guest hears: the page's shared meter. It changes no audio, and an unreadable level
// shows as silence rather than an error.
export function GuestReturnLevel({ read }: { read: () => number }) {
  return <GuestLevelMeter read={read} label={tr("Studio sound level")} />;
}
