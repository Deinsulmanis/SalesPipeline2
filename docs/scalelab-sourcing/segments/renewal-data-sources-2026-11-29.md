# Renewal data sources for the insurance Campaign 5 hooks (2026-11-29)

Research only. Small samples (kept in `runs-private/renewal-research-2026-11-29/`, not in git); no paid data, no bulk
download beyond what confirmed the fields; no import, queue or send. Spend: Firecrawl 8 of 15 credits, GetLeads 0.
This is a reading of published terms, not legal advice.

## Summary

| Source | Hook segment | Access | Cost | Verdict |
|---|---|---|---|---|
| FMCSA carrier insurance filings (DOT open data) | B_trucking (268) | Bulk API / CSV, daily | Free | **USABLE WITH CONDITIONS** (conditions we can meet) |
| California CSLB license master + workers' comp file | B_CA_contractors (17) | Bulk CSV / XLS, daily | Free | **USABLE** (conditions are ordinary) |
| Florida DWC Proof of Coverage | B_FL (13) | Lookup / export behind reCAPTCHA; bulk only by public records request | Free online; request: copy cost + possible special service charge | Online: **NOT USABLE for bulk**. Records request: **USABLE WITH CONDITIONS once delivered** (not yet requested) |

## Decision table

| Hook segment | Contacts | Source status | final_hook |
|---|---|---|---|
| Cohort A, Texas (A_TX) | 523 | Texas TDI-DWC coverage data (earlier work) | renewal_list_tx |
| Cohort A, Oregon (A_OR) | 42 | owner rule: Cohort A stays renewal_list | renewal_list_or |
| B_trucking | 268 | FMCSA usable with conditions we can meet | renewal_list_trucking |
| B_CA_contractors | 17 | CSLB usable | renewal_list_ca |
| B_FL | 13 | no usable Florida bulk route yet | hiring_growth |
| B_hiring | 141 | stays | hiring_growth |

`final_hook` counts in approved_contacts_AB.csv (1,004 rows): renewal_list_tx 523, renewal_list_trucking 268,
hiring_growth 154, renewal_list_or 42, renewal_list_ca 17.

---

## 1. FMCSA carrier insurance filings (B_trucking)

**Where:** DOT open data portal, FMCSA datasets (Socrata, free API at `https://data.transportation.gov/resource/<id>.json`,
CSV export on each page):
- Motus Insur - All With History (`c5y8-a4uz`, 180,636 rows): active / pending policies. Fields: docket_number,
  usdot_number, ins_form_code (BMC-91 / 91X / 34 / 84 ...), ins_type_code (1 = BI&PD liability), ins_class_code,
  max_cov_amount, underl_lim_amount, policy_no, effective_date, insurance_company_name, trans_date.
- Motus InsHist - All With History (`3uet-3z4i`, 91,653 rows): previous policies with cancl_effective_date,
  filing_status_reason (cancelled / replaced / transferred), ins_type_desc.
- Company Census File (`az4n-8mr2`, 4.5 M rows): USDOT number, legal / DBA name, physical and mailing address,
  phone, email, company officers, power_units, total_drivers, cargo types, carrier operation.
- Legacy ActPendInsur / Insur / InsHist (`qh9u-swkp`, `ypjt-5ydn`, `6sqe-dvqs`): frozen on 2026-05-14 ("will no
  longer be updated") when FMCSA moved registration to Motus. Same data for carriers not yet re-filed in Motus.
- Daily-difference versions (`x96h-evps` Motus Insur, `xe5s-wca7` InsHist) for incremental refresh.
- Lookup only: FMCSA Licensing & Insurance (L&I) public site and SAFER Company Snapshot.

**Access / refresh / cost:** bulk API and CSV, refreshed daily (rows updated 2026-11-28), free, no key needed
(an app token only raises rate limits).

**Coverage note:** these are federal financial-responsibility filings for interstate for-hire carriers: commercial
auto liability (BI&PD), cargo and bonds. **Not workers' compensation.** BMC-91X filings are continuous until
cancelled, so the effective date is the filing date of the current policy; a same-carrier renewal often leaves no
new filing. Renewal timing is therefore an estimate (policy anniversary), and the hook copy must say so.

**Sample:** 200 active interstate for-hire carriers with an MC docket and 2+ power units, 40 each from FL, GA, TX, OK,
IN (Census `status_code=A`), joined to Motus and legacy insurance by USDOT number.

| Measure | Result |
|---|---|
| Carriers with a BI&PD filing on record | 138 / 200 (69%) |
| ...with an effective date | 138 / 200 (69%) |
| ...found in the current Motus file | 59 / 200 (30%); 79 (40%) only in the legacy file frozen in May 2026 |
| Effective date + 1 year falls 60-120 days out | 22 / 200 (11%) |
| Policy anniversary falls 60-120 days out | 37 / 200 (18%) |
| Effective date within the last 12 months | 82 / 200 (41%); older than 2 years: 28 (14%) |
| Fleet size (power units) | median 3; 1-5: 145, 6-20: 41, >20: 14 |
| Full physical address | 200 / 200 (100%) |
| Email on a company domain (domain resolvable directly) | 50 / 200 (25%); free mailbox 146 (73%); none 4 |

By state, policy anniversary 60-120 days out: FL 10, TX 8, IN 7, GA 6, OK 6 (of 40 each).

Name + address resolve a domain for the 25% with a company email directly; for the rest, name + city matching
(the TDI method) works for larger fleets, while most 1-5 truck owner-operators have no website. For the hook this
matters little: agencies want the carrier, phone and renewal month, not the carrier's domain.

**Terms for marketing / prospecting:** the datasets carry no license restriction; DOT's DCAT catalogue lists them as
`"accessLevel": "public"` with "Rights": "public" (FMCSA CDO Office). They are US federal government works: "Copyright
protection under this title is not available for any work of the United States Government" (17 U.S.C. § 105).
No FMCSA clause restricting commercial or marketing use was found on the portal.

**Verdict: USABLE WITH CONDITIONS.** Conditions (all ones we can meet):
1. Present renewal timing as an estimate (anniversary of the current filing), never as a confirmed expiry.
2. Check both the Motus and the legacy file until FMCSA finishes the migration; prefer Motus where both exist.
3. Commercial auto / cargo only; do not imply workers' comp data.
4. Carrier contact fields (officer names, phones, emails) are personal data for owner-operators: any outreach by the
   agencies to carriers must follow CAN-SPAM / TCPA / DNC; the ScaleLab hook only needs counts and examples.
5. Re-pull before use (daily refresh); cancellations come from InsHist.

## 2. California CSLB contractor license data (B_CA_contractors)

**Where:** CSLB Public Data Portal, `https://www.cslb.ca.gov/onlineservices/dataportal/ContractorList` ("Master list of
California licensed contractors"): three statewide files, License Master, Workers' Compensation, Personnel. Also by
classification / county (`.../ListByClassification`), and Instant License Check (lookup).

**Fields:**
- Workers' Compensation file (confirmed from the file header): LicenseType, LicenseNo, LastUpdate,
  WorkersCompCoverageType, WCInsuranceCompany, WCPolicyNo, EffectiveDate, ExpirationDate, CancellationDate,
  WCSuspendDate.
- License Master (per the portal): license number, business name, address, telephone, license status, issue /
  expiration dates, classifications, bond information, workers' comp information (incl. exemption status).
- Personnel: license number, personnel names, titles, classifications, bond information.
- "Email addresses are not provided (Business & Professions Code Section 27)."

**Access / refresh / cost:** bulk CSV or XLS, statewide, refreshed daily (file dated 11/28/2026), "There is no charge
for this service."

**Sample:** the first 11,288 rows of the Workers' Compensation file (license numbers 1000003-1024514; only the first
1.5 MB was read).

| Measure | Result |
|---|---|
| Coverage type | WC insurance 10,807; leasing firm / temp agency 364; out of state 101; self-insured 16 |
| Insured rows with policy dates (effective + expiration) | 10,809 / 10,823 (~100%) |
| Insured rows with a current (unexpired, uncancelled) policy | 6,838 (63%) |
| Insured rows expiring 60-120 days out | 1,253 (11.6%) |

Exemptions (contractors with no employees) are flagged in the License Master, not as policy rows; they are not WC
prospects. The sample is weighted to newer license numbers; the statewide rate should be similar because policies
renew all year round.

**Terms for marketing / prospecting:** the portal's "Conditions of Use" link goes to the State of California use
policy (`https://www.ca.gov/use/`): "In general, information presented on this website, unless otherwise indicated,
is considered in the public domain. It may be distributed or copied as permitted by law." CSLB's own disclaimer:
"The information provided is current as of the date reflected below the download file link. Changes to license
status can occur at any time." No clause restricting commercial use was found.

**Verdict: USABLE.** Conditions:
1. No email addresses (B&P § 27): contact is by phone or mail, or by matching to a domain separately.
2. Re-verify license and policy status before use (data is current only as of the download date).
3. Phone outreach by the agencies must respect DNC / TCPA.

## 3. Florida DWC Proof of Coverage (B_FL)

**Where:** Division of Workers' Compensation Data Portal, Proof of Coverage Database,
`https://dwcdataportal.fldfs.com/ProofOfCoverage.aspx`; instructions at `.../ProofOfCoverageSearchPageInstructions.aspx`.

**Fields** (from the official instructions, "The following fields may be viewed when exporting to excel"): Policy
Number, Policy Effective Date, Policy Cancellation Date, Policy Expiration Date, Named Insured, Governing Class Code,
Agency Name, Agency City, Agency State, Carrier Name, Wrap-Up Indicator, PEO Client, Employer Name, Employer Address
Street / Street2 / City / State / Zip / County, Employer Phone Number, NAICS. Searches include "Expiration Date"
(one date at a time, with an insurer or a county selected; both cannot be "All").

**CAPTCHA limitation:** every search is gated by Google reCAPTCHA (sitekey present on the page). One export is one
expiration date x one county (or insurer), by hand, so a statewide 60-120-day window means hundreds of manual
exports. Automating past the CAPTCHA would breach the site's controls and is not an option.

**Bulk route: public records request** (Chapter 119, F.S.).
- Submit to the Division of Workers' Compensation by email: `DWCPublicRecordsRequest@myfloridacfo.com` (the DFS
  public records page lists `DWC-PublicRecordsRequest@myfloridacfo.com`; send to both), or via the DFS portal
  `https://fldfs.justfoia.com/publicportal/home/track`; mail, fax, phone and walk-in are also accepted.
- Process (DWC page): acknowledged within 24 hours; records identified, "invoiced if applicable, inspected for
  confidentiality, and redacted. Pre-payment is required prior to release of the records."
- Fee: § 119.07(4), F.S.: copy cost, and "if the nature or volume of public records requested ... is such as to
  require extensive use of information technology resources or extensive clerical or supervisory assistance ... the
  agency may charge ... a special service charge, which shall be reasonable". A data extract would likely carry a
  special service charge; the amount is quoted per request.
- Turnaround: not published beyond the 24-hour acknowledgement.
- Commercial use: § 119.01(1), F.S.: "all state, county, and municipal records are open for personal inspection and
  copying by any person." The law sets no purpose test and no commercial-use ban. Confidential items (e.g. FEINs) may
  be redacted. DFS disclaimer: "The Department of Financial Services shall be held harmless against all claims ...
  resulting from this disclosure of information."

**Verdict:** online export **NOT USABLE** for bulk (CAPTCHA, one date x one county per export). Public records extract
**USABLE WITH CONDITIONS** once received: prepayment of the quoted special service charge, redactions accepted,
re-request on a schedule (no live feed). No request has been sent (owner decision), so B_FL uses hiring_growth until
data arrives.

## Next steps (not done; need the owner's go-ahead)
- Florida: send the public records request for a POC extract (policies expiring in a rolling 60-120-day window,
  statewide, with employer and agency fields) and ask for the fee quote.
- Trucking: build the renewal-month extract (Motus first, legacy fallback) for the 268 B_trucking agencies' states.
- California: monthly pull of the WC file filtered to expirations 60-120 days out, joined to the License Master
  for business name, phone and classification.
