/** The ways one Nigerian number is written: 0803..., 234803... and +234803... (same rule as the CRM server). */
export function phoneForms(phone: string): string[] {
  const digits = phone.replace(/\D/g, '');
  const local = /^234(\d{10})$/.exec(digits)?.[1] ?? /^0(\d{10})$/.exec(digits)?.[1];
  return local ? [`0${local}`, `234${local}`, `+234${local}`] : [phone.trim()];
}

/** Matches the customer who has this number, as their main number or one of their others. */
export function customerPhoneMatch(phone: string) {
  const forms = phoneForms(phone);
  return { $or: [{ customer_phone: { $in: forms } }, { other_phones: { $in: forms } }] };
}

/** A customer's other numbers as the till takes them: left out when there are none. */
export const otherPhonesOf = (row: { other_phones?: string[] | null }) =>
  row.other_phones?.length ? { otherPhones: [...row.other_phones] } : {};
