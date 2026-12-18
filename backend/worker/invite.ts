const CALL_MINUTES = 30;

const stamp = (date: Date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const escapeText = (text: string) => text.replace(/\\/g, "\\\\").replace(/;/g, "\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** A calendar invite that any mail client can add. Replacing the UID's event needs the same UID. */
export function buildInvite(input: { uid: string; startsAt: Date; summary: string; description: string; organizer: string; attendees: string[] }): { filename: string; content: string; contentType: string } {
  const end = new Date(input.startsAt.getTime() + CALL_MINUTES * 60_000);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Tano Concept//Call booking//EN",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    `UID:${input.uid}`,
    `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(input.startsAt)}`,
    `DTEND:${stamp(end)}`,
    `SUMMARY:${escapeText(input.summary)}`,
    `DESCRIPTION:${escapeText(input.description)}`,
    `ORGANIZER:mailto:${input.organizer}`,
    ...input.attendees.map((address) => `ATTENDEE;RSVP=TRUE:mailto:${address}`),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return { filename: "invite.ics", content: Buffer.from(`${lines.join("\r\n")}\r\n`).toString("base64"), contentType: "text/calendar" };
}
