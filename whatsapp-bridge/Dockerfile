FROM golang:1.26-alpine AS builder
WORKDIR /src
COPY go.mod go.sum* ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /out/ecoturni-bridge .

FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata wget
WORKDIR /app
COPY --from=builder /out/ecoturni-bridge /app/ecoturni-bridge
ENV DATA_DIR=/data \
    LISTEN_ADDR=:8090 \
    TZ=Europe/Rome
VOLUME ["/data"]
EXPOSE 8090
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s --retries=3 \
    CMD wget -qO- http://127.0.0.1:8090/health || exit 1
ENTRYPOINT ["/app/ecoturni-bridge"]
