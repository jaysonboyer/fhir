"use client";

// Error boundary for every page: a failed query shows this instead of a blank screen.
export default function ErrorPage({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <section className="card">
      <h1>Something went wrong</h1>
      <p className="error">{error.message}</p>
      <button type="button" onClick={reset}>
        Try again
      </button>
    </section>
  );
}
