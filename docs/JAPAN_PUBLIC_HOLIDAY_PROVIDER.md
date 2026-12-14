# Japan Public Holiday Provider (#314)

## Contract and trust boundary

Offline opt-in provider of confirmed holiday facts; #310 owns business/operating day and exceptions, #156 persisted decisions, #56 time, #289 presentation. No remote fetch, automatic promotion, scheduler or consumer changes.

Sources: Cabinet Office https://www8.cao.go.jp/chosei/shukujitsu/gaiyou.html and CSV https://www8.cao.go.jp/chosei/shukujitsu/syukujitsu.csv; NAOJ https://eco.mtk.nao.ac.jp/koyomi/yoko/ for equinox publication. Annual table fixtures cover 2026 (18 days) and 2027 (17 days). Actual CSV bytes, encoding, header, date format, hash and complete 1955–2027 snapshot are unverified. The explicit import profile is a fixture contract, not a compatibility claim. Actual source validation and production promotion are separate human gates.

- Snapshot metadata is immutable: ID, source URL, retrieval instant, raw SHA-256, inclusive coverage, provenance fixture/official-verified, completeness and evidence. Trusted caller must independently attest source and completeness; parser/hash cannot prove either. Complete attested coverage permits negative facts; partial coverage only known positive facts; outside coverage unavailable. Confirmed only; no estimated equinox fallback.
- Strict LocalDate, original official Japanese name, reject duplicate, invalid date, blank name, out-of-range, unsupported classification. Kind national/substitute/citizens/official-unclassified; explicit evidence for classified rows, never infer legal kind from name. Official annual table Article 3(2) for 2026-05-06/2027-03-22, Article 3(3) for 2026-09-22.
- getHoliday returns known fact, null for complete covered non-holiday, or error. listHolidays requires complete inclusive ordered coverage; max 36,600 days. Copy/freeze records. Explicit caller-selected verified old snapshot fallback after external retrieval failure; no fetch or silent promotion. Compare complete shared range for added/removed/renamed/kind change; dates moving without identity evidence are add/remove. Preserve old facts and version; caller increments calendar version upon update.
- #310 adapter maps every day in explicit complete range; independent caller closure flags, existing override priority; official-use rejects fixture provenance. Fixture complete coverage only for deterministic tests; no production attestation from fixture.

## Import and update

Raw Uint8Array, 1 MiB/10,000 rows, copy bytes before async work, explicit utf-8 or shift_jis fatal decode, reject replacement, no guessing/retry. Raw SHA-256 Web Crypto. UTF-8 BOM and LF/CRLF. Contracted exact ordered two-column header: 国民の祝日・休日月日,国民の祝日・休日名称. Strict slash YYYY/M/D (1–2 digit month/day) converted to ISO using existing LocalDate. Preserve names; reject malformed CSV, HTML/header mismatch, missing/extra cells, duplicates, blank name, invalid dates, out-of-range. Reuse #262 CSV dry run, all rows must pass, no partial acceptance. Classification evidence keyed by exact date/name; reject unmatched, duplicate or contradictory entries. No raw content logs. Caller verifies actual source externally, checks candidate diff, retains old verified snapshot on failure, never silently extends coverage.

## Acceptance

Original V1–12/C1–9 retained. Deterministic fixture tests for annual 2026/2027, historical single-day example, both encodings, hash, negative cases, fallback, diff and #310 integration. CI has no remote dependency. Real CSV compatibility and complete official verified snapshot separate unexecuted gates; original criteria requiring real data remain unaccepted.
