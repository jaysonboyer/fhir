// Job 2, streaming: patients with 2 or more ED visits inside a 30-day window ("frequent ED utilizers").
// Reads fhir.Encounter straight from Kafka and prints each window as it changes. Runs until Ctrl-C.
//
// The windows use event time (when the visit happened), not processing time (when the message arrived).
// The watermark says how late a visit may arrive and still count: Spark keeps a window open until the latest
// event time it has seen is 30 days past the window's end, then drops its state and ignores later stragglers.
// No checkpoint on purpose: every run starts from the beginning of the topic, so you can replay it freely.

import org.apache.spark.sql.functions._
import org.apache.spark.sql.streaming.Trigger

val encounters = spark.readStream
  .format("kafka")
  .option("kafka.bootstrap.servers", "kafka:19092")
  .option("subscribe", "fhir.Encounter")
  .option("startingOffsets", "earliest")
  .load()
  .select(col("key").cast("string").as("patient_id"), col("value").cast("string").as("json"))
  .select(
    col("patient_id"),
    get_json_object(col("json"), "$.id").as("id"),
    get_json_object(col("json"), "$.class.code").as("class"),
    get_json_object(col("json"), "$.period.start").cast("timestamp").as("event_time")
  )
  .where(col("class") === "EMER")

val frequentEd = encounters
  .withWatermark("event_time", "30 days")
  // At-least-once upstream: run `pnpm produce` twice and every visit is in the topic twice. Drop repeats of the
  // same encounter id, remembering ids only as long as the watermark, so the state does not grow forever.
  .dropDuplicatesWithinWatermark("id")
  .groupBy(window(col("event_time"), "30 days", "10 days"), col("patient_id")) // 30-day windows, a new one every 10 days
  .agg(count("*").as("ed_visits"))
  .where(col("ed_visits") >= 2)
  .select(
    date_format(col("window.start"), "yyyy-MM-dd").as("window_start"),
    date_format(col("window.end"), "yyyy-MM-dd").as("window_end"),
    substring(col("patient_id"), 1, 8).as("patient"),
    col("ed_visits")
  )

val query = frequentEd.writeStream
  .format("console")
  .outputMode("update") // print only the windows that changed in this micro-batch
  .option("truncate", "false")
  .trigger(Trigger.ProcessingTime("5 seconds"))
  .start()

println("\n>>> ed-windows: patients with 2+ ED visits in a 30-day window, printed as windows change. Ctrl-C to stop.\n")
query.awaitTermination()
