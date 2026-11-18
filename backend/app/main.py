from fastapi import FastAPI

app = FastAPI(title="my-office")


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
