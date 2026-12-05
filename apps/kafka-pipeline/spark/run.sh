#!/bin/sh
# Runs one Scala job file in spark-shell: spark/run.sh <job> [spark-shell options]
# Fed through :paste so multi-line expressions compile as a whole, the way they would in a compiled app.
# shortcut: a script in spark-shell, not an sbt project; move to sbt + spark-submit if the jobs grow.
job=$1
shift
(echo ':paste'; cat "spark/$job.scala") |
  /opt/spark/bin/spark-shell --master 'local[*]' --conf spark.jars.ivy=/work/.cache/ivy --conf spark.ui.showConsoleProgress=false "$@"
