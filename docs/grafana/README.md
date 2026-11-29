# Grafana dashboard for the NerdQAxe++ /metrics endpoint

1. Add a scrape job to Prometheus (replace the IP with your miner):

```yaml
scrape_configs:
  - job_name: nerdqaxe
    metrics_path: /metrics
    scrape_interval: 30s
    static_configs:
      - targets: ['192.168.0.17']
```

2. In Grafana choose Dashboards > New > Import, upload `nerdqaxe-dashboard.json`, and pick your Prometheus data source.

The miner only answers requests from your local network.
