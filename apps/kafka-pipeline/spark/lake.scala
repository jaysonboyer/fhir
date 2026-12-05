// Job 1, streaming: every fhir.* topic -> Parquet files in .cache/lake/, partitioned by resource type and year.
// Runs until Ctrl-C. Restart it and it carries on from its checkpoint, not from the beginning.
//
// The checkpoint stores the Kafka offsets and the list of files written, together, after each micro-batch.
// That is why the file output is exactly-once: a crash mid-batch rewrites that batch, and the half-written
// files are never listed. Duplicates the *producer* sent are still two Kafka records, so they are still two
// rows; the batch job (risk.scala) removes those.

import org.apache.spark.sql.functions._
import org.apache.spark.sql.streaming.Trigger

// When each resource happened, by type: the same choice produce.ts makes (timeOf in src/events.ts).
val eventTimePaths = Map(
  "Patient" -> Seq("$.birthDate"),
  "Encounter" -> Seq("$.period.start"),
  "Condition" -> Seq("$.onsetDateTime", "$.recordedDate"),
  "Observation" -> Seq("$.effectiveDateTime", "$.issued"),
  "MedicationRequest" -> Seq("$.authoredOn"),
  "Procedure" -> Seq("$.performedPeriod.start", "$.performedDateTime"),
  "Immunization" -> Seq("$.occurrenceDateTime"),
  "Claim" -> Seq("$.billablePeriod.start", "$.created")
)
val eventTime = eventTimePaths.foldLeft(lit(null).cast("string")) { case (acc, (rtype, paths)) =>
  when(col("resource_type") === rtype, coalesce(paths.map(p => get_json_object(col("json"), p)): _*)).otherwise(acc)
}.cast("timestamp")

val raw = spark.readStream
  .format("kafka")
  .option("kafka.bootstrap.servers", "kafka:19092")
  .option("subscribePattern", "fhir\\.(?!dlq$).*") // every resource topic, not the DLQ
  .option("startingOffsets", "earliest") // only used the first time; after that the checkpoint decides
  .load()

val rows = raw
  .select(
    col("topic"),
    regexp_replace(col("topic"), "^fhir\\.", "").as("resource_type"),
    col("key").cast("string").as("patient_id"),
    col("value").cast("string").as("json"),
    col("partition").as("kafka_partition"),
    col("offset").as("kafka_offset"),
    col("timestamp").as("kafka_time") // when it was produced: processing time, not when it happened
  )
  .withColumn("id", get_json_object(col("json"), "$.id"))
  .withColumn("event_time", eventTime)
  .withColumn("event_year", year(col("event_time")))
  .where(col("id").isNotNull) // unparseable messages: the Kafka consumers dead-letter these

val query = rows.writeStream
  .format("parquet")
  .option("path", "/work/.cache/lake")
  .option("checkpointLocation", "/work/.cache/checkpoints/lake")
  .partitionBy("resource_type", "event_year")
  .trigger(Trigger.ProcessingTime("10 seconds"))
  .start()

println("\n>>> lake: streaming fhir.* into .cache/lake/ every 10 seconds. Ctrl-C to stop.\n")
query.awaitTermination()
