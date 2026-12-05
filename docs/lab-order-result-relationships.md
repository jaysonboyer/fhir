# Lab order and result relationships in FHIR R4

In FHIR R4, references run in one direction: toward the Patient and back toward the
order. `Patient` holds no references to its orders or results, and `ServiceRequest`
holds none to its results. You get from patient to order to result by searching, not by
following references forward.

Five resources carry the chain: **ServiceRequest** (the order), **Specimen** (what was
collected), **Observation** (each result value), **DiagnosticReport** (the signed report
that groups results), and **Patient** (the subject they all point to).

## Relationship diagram

Arrows run from the resource that holds the reference to its target.

```mermaid
flowchart BT
    SR[ServiceRequest<br/>the lab order]
    SP[Specimen<br/>what was collected]
    OB[Observation<br/>one result value]
    DR[DiagnosticReport<br/>the signed report]
    PT((Patient))

    SR -- subject --> PT
    SP -- subject --> PT
    OB -- subject --> PT
    DR -- subject --> PT

    OB -- basedOn --> SR
    DR -- basedOn --> SR
    DR -- result --> OB

    SR -- specimen --> SP
    SP -- request --> SR
    OB -- specimen --> SP
    DR -- specimen --> SP

    OB -- hasMember --> OB
```

## Core resources

Every resource in the chain points to the Patient through `subject`. The results point
to the order through `basedOn`.

| Resource | Role | Key reference elements |
|---|---|---|
| Patient | The subject | None outbound for this purpose |
| ServiceRequest | The lab order, for example "order a CBC" | `subject` → Patient; `requester` → Practitioner / PractitionerRole / Organization; `encounter` → Encounter; `specimen` → Specimen; `performer` → Organization (the lab); `code` = test ordered, usually LOINC; `requisition` = shared ID grouping orders placed together |
| Specimen | What was collected | `subject` → Patient; `request` → ServiceRequest; `collection.collector` → Practitioner |
| Observation | One result value, for example hemoglobin 13.2 g/dL | `subject` → Patient; `basedOn` → ServiceRequest; `specimen` → Specimen; `encounter` → Encounter; `performer`; `hasMember` → Observation (panel to components); `derivedFrom` → Observation (calculated values) |
| DiagnosticReport | The signed lab report that groups results | `subject` → Patient; `basedOn` → ServiceRequest; `result` → Observation[]; `specimen` → Specimen[]; `performer`; `resultsInterpreter`; `presentedForm` = PDF or text attachment |

## Supporting resources

These are optional and depend on the workflow.

| Resource | Role | Key reference elements |
|---|---|---|
| Encounter | The visit the order was placed in | `subject` → Patient |
| Task | Tracks fulfillment between the ordering system and the lab; mostly seen in order-routing workflows | `focus` → ServiceRequest; `for` → Patient; `output` → DiagnosticReport / Observation |
| Procedure | The specimen draw itself, if recorded | `basedOn` → ServiceRequest; `subject` → Patient |
| Practitioner / PractitionerRole / Organization | Who ordered, collected, performed and interpreted | Targets of `requester`, `collector`, `performer`, `resultsInterpreter` |

## Querying

Because references only point back toward the order and the patient, you search in
reverse and use `_include` / `_revinclude` to pull related resources in one call.

| Goal | Request |
|---|---|
| A patient's lab orders | `GET /ServiceRequest?subject=Patient/123&category=laboratory` |
| A patient's lab results | `GET /Observation?patient=123&category=laboratory` |
| Reports for an order, with their results | `GET /DiagnosticReport?based-on=ServiceRequest/abc&_include=DiagnosticReport:result` |
| An order plus every report that fulfils it | `GET /ServiceRequest/abc?_revinclude=DiagnosticReport:based-on` |

US Core narrows this further: lab Observations must carry `category = laboratory`, lab
DiagnosticReports `category = LAB`, and both use LOINC codes.

## Caveats

- **Real servers often leave out `basedOn` or `specimen`**, so don't count on the full
  chain being populated. Fall back to matching on patient, encounter, LOINC code and
  dates.
- **This page was written from knowledge of the R4 specification**, not checked line by
  line against the published pages or any specific EHR (Cerner, Epic).

## Sources

- [FHIR R4 ServiceRequest](https://hl7.org/fhir/R4/servicerequest.html)
- [FHIR R4 Specimen](https://hl7.org/fhir/R4/specimen.html)
- [FHIR R4 Observation](https://hl7.org/fhir/R4/observation.html)
- [FHIR R4 DiagnosticReport](https://hl7.org/fhir/R4/diagnosticreport.html)
- [FHIR R4 Task](https://hl7.org/fhir/R4/task.html)
