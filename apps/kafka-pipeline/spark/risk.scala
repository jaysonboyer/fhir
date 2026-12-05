// Job 3, batch: reads the Parquet lake that lake.scala writes, scores every patient, writes the scores to
// Postgres table patient_risk (replacing it), prints the top 10, and exits. The nightly-job shape.
//
// The score is a teaching example, not a clinical model: points for recent ED visits, inpatient stays,
// chronic conditions and a high latest HbA1c. "Recent" is the 12 months before the newest event in the lake,
// so the result does not depend on the day you run it.

import org.apache.spark.sql.expressions.Window
import org.apache.spark.sql.functions._

val lake = spark.read.parquet("/work/.cache/lake")

// At-least-once upstream: a resource the producer sent twice is two rows here. Keep one per resource.
val resources = lake.dropDuplicates("resource_type", "id")
println(s"\n>>> ${lake.count()} rows in the lake, ${resources.count()} after removing duplicates")

val asOf = resources.agg(max("event_time")).first().getTimestamp(0)
val recent = col("event_time") >= add_months(lit(asOf), -12)

val encounters = resources
  .where(col("resource_type") === "Encounter" && recent)
  .withColumn("class", get_json_object(col("json"), "$.class.code"))
  .groupBy("patient_id")
  .agg(
    sum(when(col("class") === "EMER", 1).otherwise(0)).as("ed_visits_12m"),
    sum(when(col("class") === "IMP", 1).otherwise(0)).as("inpatient_stays_12m")
  )

// Synthea marks long-term conditions with "(disorder)" in the display text; good enough for a lab.
val conditions = resources
  .where(col("resource_type") === "Condition")
  .withColumn("display", get_json_object(col("json"), "$.code.text"))
  .where(col("display").contains("(disorder)"))
  .groupBy("patient_id")
  .agg(countDistinct("display").as("chronic_conditions"))

// The latest HbA1c per patient: a window function, the batch version of what care-gaps.ts keeps in memory.
val latestA1c = resources
  .where(col("resource_type") === "Observation")
  .where(get_json_object(col("json"), "$.code.coding[0].code") === "4548-4")
  .withColumn("a1c", get_json_object(col("json"), "$.valueQuantity.value").cast("double"))
  .withColumn("n", row_number().over(Window.partitionBy("patient_id").orderBy(col("event_time").desc)))
  .where(col("n") === 1)
  .select(col("patient_id"), col("a1c").as("latest_a1c"))

val patients = resources
  .where(col("resource_type") === "Patient")
  .select(
    col("patient_id"),
    concat_ws(" ", get_json_object(col("json"), "$.name[0].given[0]"), get_json_object(col("json"), "$.name[0].family"))
      .as("name"),
    get_json_object(col("json"), "$.birthDate").as("birth_date")
  )

val scored = patients
  .join(encounters, Seq("patient_id"), "left")
  .join(conditions, Seq("patient_id"), "left")
  .join(latestA1c, Seq("patient_id"), "left")
  .na.fill(0, Seq("ed_visits_12m", "inpatient_stays_12m", "chronic_conditions"))
  .withColumn(
    "risk_score",
    col("ed_visits_12m") * 3 + col("inpatient_stays_12m") * 5 + col("chronic_conditions") +
      when(col("latest_a1c") > 7, 4).otherwise(0)
  )
  .withColumn("as_of", lit(asOf))
  .orderBy(col("risk_score").desc)

scored.write
  .format("jdbc")
  .option("url", "jdbc:postgresql://postgres:5432/fhir")
  .option("driver", "org.postgresql.Driver")
  .option("dbtable", "patient_risk")
  .option("user", "fhir")
  .option("password", "fhir")
  .mode("overwrite")
  .save()

println(s">>> Scored ${scored.count()} patients as of $asOf; written to Postgres table patient_risk. Top 10:")
scored.drop("patient_id", "as_of").show(10, truncate = false)
System.exit(0)
