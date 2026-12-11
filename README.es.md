# Fintech Transactions DB

**La capa de datos de una billetera digital: particionado, índices y optimización de consultas en PostgreSQL con un benchmark reproducible de 1 millón de filas, sharding a nivel aplicación con hashing consistente, transferencias concurrentes seguras y MongoDB para datos de actividad.**

> 🇺🇸 [Read in English](README.md)

Proyecto **3 de 11** de mi serie *Fintech Backend*. Este cubre **bases de datos: SQL, NoSQL, sharding, índices y optimización de consultas**.

## Resultados (1,000,000 de transacciones)

| Consulta | Técnica | Antes | Después | Mejora |
|---|---|---:|---:|---:|
| Estado de cuenta, últimos 50 | índice compuesto | 34.3 ms | 0.13 ms | **266×** |
| Últimos 30 días de una cuenta activa | índice covering (`INCLUDE`) | 1.71 ms | 0.72 ms | **2.4×** |
| Cola de transacciones pendientes | índice parcial (416 kB vs 39 MB) | 32.6 ms | 0.14 ms | **234×** |
| Reporte mensual | rango en vez de función → partition pruning | 123 ms | 11.7 ms | **10×** |
| Búsqueda sin distinguir mayúsculas | índice de expresión | 102 ms | 0.26 ms | **391×** |
| Página profunda del estado de cuenta | keyset en vez de `OFFSET` | 37.4 ms | 0.09 ms | **398×** |

Reporte completo: [docs/benchmark-report.md](docs/benchmark-report.md). Se regenera con `npm run bench`.

## Cómo correrlo

```bash
git clone https://github.com/Alfredo2510/fintech-transactions-db.git
cd fintech-transactions-db
npm install
docker compose up -d
cp .env.example .env
npm run db:migrate && npm run db:seed -- --rows 1000000
npm test
npm run bench
```

## Cómo explicarlo en una entrevista

**"¿Cómo decides qué índices crear?"**
Solo creo un índice si una consulta real lo necesita y lo mido con `EXPLAIN (ANALYZE, BUFFERS)` antes y después.
Cada índice acelera lecturas pero hace más lentas las escrituras y ocupa memoria. Regla: columnas de igualdad
primero, luego las de orden o rango.

**"¿Qué es un índice covering? ¿Y uno parcial?"**
Covering: guarda en el índice las columnas que la consulta lee (`INCLUDE`), así Postgres no visita la tabla
(Index Only Scan). Parcial: indexa solo un subconjunto (`WHERE status = 'pending'`); aquí pesa 416 kB contra 39 MB
de un índice completo.

**"¿Por qué tu consulta no usa el índice?"**
Causa típica: una función sobre la columna (`to_char(created_at, ...)`, `lower(x)`). La solución es reescribir
como rango sobre la columna o crear un índice de expresión. En el reporte mensual eso hizo que Postgres leyera
1 partición en vez de 17.

**"¿Por qué particionar por mes?"**
Las consultas por fecha leen solo las particiones necesarias, archivar un mes es un `DETACH` instantáneo y los
índices por partición son pequeños. El costo: las llaves únicas deben incluir la fecha, por eso la idempotencia
vive en su propia tabla.

**"¿Cómo evitas el doble gasto?"**
Bloqueo las dos billeteras con `SELECT ... FOR UPDATE`, siempre en orden de id para no tener deadlocks, y guardo la
llave de idempotencia en la misma transacción. Además hay un `CHECK (balance >= 0)`. Las pruebas lanzan 10 retiros
simultáneos y solo pasan los que alcanzan el saldo.

**"¿Cómo harías sharding?"**
Por cliente (`owner_id`), para que todo lo de un cliente quede en un solo servidor y siga teniendo transacciones ACID.
Uso hashing consistente con nodos virtuales: al agregar un quinto shard solo se mueve el 20.7% de los clientes, contra
casi 80% con `hash % N`. Los reportes globales usan scatter-gather. Las transferencias entre shards no pueden ser una
sola transacción; requieren una saga, y el código lo rechaza de forma explícita.

**"¿Cuándo usarías MongoDB en vez de Postgres?"**
El dinero va en Postgres (transacciones, restricciones). Los eventos de actividad (logins, dispositivos, geolocalización)
cambian de forma según el tipo, son muchos y caducan: en MongoDB los valido con `$jsonSchema`, los borro solos con un
índice TTL y guardo un documento "feed" por billetera para leer la pantalla principal en una sola consulta.

**"Cuéntame de un bug que hayas encontrado."**
La paginación por cursor se saltaba una fila: JavaScript guarda milisegundos y Postgres microsegundos, así que el cursor
apuntaba un poco antes. Lo detectó una prueba y lo corregí guardando el timestamp completo como texto.

## Decisiones de diseño (ADRs)

- [0001 — Particionado mensual](docs/adr/0001-monthly-partitioning.md)
- [0002 — Índices justificados con mediciones](docs/adr/0002-benchmark-driven-indexes.md)
- [0003 — Sharding por cliente](docs/adr/0003-shard-by-customer.md)
- [0004 — Postgres para dinero, MongoDB para actividad](docs/adr/0004-postgres-for-money-mongodb-for-activity.md)
- [0005 — Bloqueos para transferencias](docs/adr/0005-locking-for-transfers.md)

## La serie Fintech Backend

| # | Habilidad | Repo |
|---|---|---|
| 1 | Diseño de APIs | [fintech-ledger-api](https://github.com/Alfredo2510/fintech-ledger-api) |
| 2 | Autenticación y autorización | [fintech-auth-service](https://github.com/Alfredo2510/fintech-auth-service) |
| 3 | Bases de datos | **fintech-transactions-db** (este) |
| 4–11 | Caching, eventos, concurrencia, sistemas distribuidos, seguridad, observabilidad, cloud, IA | próximamente |

## Licencia

MIT
