export function vendorOpen(vendor, now = new Date()) {
  const closure = vendor.temporaryClosure;
  if (closure && (!closure.until || Date.parse(closure.until) > now.getTime()))
    return false;
  if (!vendor.hours?.enabled) return true;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Lagos",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(
    parts.weekday,
  );
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  const parse = (clock) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
  const open = parse(vendor.hours.open);
  const close = parse(vendor.hours.close);
  const days = vendor.hours.days || [0, 1, 2, 3, 4, 5, 6];
  if (open === close) return days.includes(weekday);
  return close > open
    ? days.includes(weekday) && minutes >= open && minutes < close
    : (minutes >= open && days.includes(weekday)) ||
        (minutes < close && days.includes((weekday + 6) % 7));
}
