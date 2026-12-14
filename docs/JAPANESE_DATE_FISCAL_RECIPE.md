# Japanese Date / Fiscal Recipe (#318)

Opt-in pure TypeScript building blocks. ISO LocalDate is the source of truth, not a formatted string or instant. No automatic consumer activation, remote service, DB, scheduler, report renderer, or payment execution.

## Civil date and era

Reuse #309 strict LocalDate, month end and day arithmetic. YearMonth is YYYY-MM (0001–9999); addCalendarMonths shifts the month only; dateInMonth explicitly rejects or clamps a missing day. No JS overflow or implicit zone.

formatJapaneseEra uses Intl Japanese calendar, Latin digits, UTC and formatToParts. numeric/gannen affects presentation only. Unsupported runtime parts fail explicitly. ICU/CLDR runtime differences must be tested before formal document use; a formatted future date is not confirmation of a future era. #289's Instant formatter is unchanged.

createJapaneseEraParser is a separate opt-in boundary, not the inverse of Intl. Caller provides a versioned finite era dataset with key, full name, optional short alias, inclusive effective dates and explicit profile (longJapanese or shortSlash, allowGannen). Long grammar accepts exact full name or declared alias with Japanese year/month/day markers; slash accepts only the declared short alias. No whitespace or implicit normalization. Reject unknown, ambiguous, out-of-range and nonexistent dates. No bundled era database, prediction or auto-extension. Fixture era coverage is not a claim of a future era end.

## Date policies and historical facts

DatePolicy effective range is [effectiveFrom,effectiveTo), open-ended only if omitted. Resolve a version using an explicit effective date before calculation; duplicate versions, overlaps and gaps fail. Gaps are not replaced with defaults. Calculations consume the selected policy throughout, including when an output crosses its effective boundary. Store resolved facts and versions through #156 at the project boundary; read historical facts as stored, never reevaluate with current policy. Returned decisions are immutable plain data.

## Fiscal year and quarter

FiscalYearPolicy explicitly chooses start month/day (valid every year) and label start_year or end_year (year of inclusive last day). Jan 1 has same-year start/end label. Custom labels are project extensions. Fiscal periods are [fromInclusive,toExclusive), with inclusive end separately returned. Quarter/month boundaries use original fiscal anchor with short-month clamp, not chained clamped dates. 4/1 start: 2026-03-31 FY2025; 2026-04-01 FY2026; 2027-01-01 FY2026 Q4. 9/1, 10/15 and Jan 1 are supported. Feb 29 start is rejected. Unrepresentable boundary fails, never wraps.

## Closing and business-day adjustment

ClosingDayPolicy explicitly chooses month_end or day_of_month plus missing-day policy month_end/reject/next_month. next_month carries overflow days from original month end: February 31 in 2026 yields March 3. The target YearMonth remains the identity. Closing period uses previous nominal closing + 1 day through current nominal closing + 1 day (exclusive), e.g. 20th October 2026 -> [2026-09-21,2026-10-21). Previous unresolvable date or non-increasing boundaries fail. Nominal period does not move when settlement candidate moves.

Shared adjustBusinessDate delegates to #310 isBusinessDay and previous/nextBusinessDay, keeping already-business dates. none needs no calendar; adjusted policies require explicit matching calendar key and carry calendar version. Propagate unknown holiday, effective-range and search errors. Do not directly query #314 or substitute weekends. BusinessDate vs CalendarDate is an explicit caller choice from #310.

## Payment-day recipe

Optional daysOfMonth and includeMonthEnd; no default Gotobi. Explicit invalid/duplicate days reject; absent days in short months skip. Actual month end included once. Membership is nominal only; listScheduledPaymentDays returns sorted adjusted groups retaining sorted nominal dates, per-nominal reasons and policy/calendar version. Month spill is permitted; cross-month aggregation and next-schedule search belong to the caller/project extension. Candidate dates are not invoice due dates or bank settlement guarantees.

## Integration and acceptance

#289: format resolved ISO date for presentation; no change to Instant contract. #306: create ReportViewModel from resolved historical fact (e.g. fiscalLabel, periodFrom, periodEnd, fiscalPolicyVersion, closingPolicyVersion), not current calculation rules. Renderer never calculates fiscal or closing dates. #51 consumes resolved candidate date for a separate scheduling/timezone policy; no scheduler changes. #156 retains source snapshot and versioned result. No UI/API, tax/payroll, real delivery, production policy or persistence activation.

Validation mapping: V1–3 japanese-era tests, V4–6 fiscal-year tests, V7–9 closing-day tests, V10–12 payment-day tests, V13–14 date-policy tests, V15 all deterministic node:test fixtures through existing CI. C1 era boundary; C2 fiscal; C3 closing; C4 optional payment; C5 shared #310 adjustment; C6 LocalDate/Intl/Calendar/Report boundaries; C7 date-policy and immutable resolved results; C8 scoped diff and no remote changes. Existing Calendar/Holiday/Localization/Report/Scheduler implementations are not changed. Fixture-only acceptance does not imply actual report, real scheduler or production use.
