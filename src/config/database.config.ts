import { registerAs } from "@nestjs/config";

export default registerAs("database", () => ({
  type: "postgres",
  host: process.env.DATABASE_HOST || "localhost",
  port: parseInt(process.env.DATABASE_PORT, 10) || 5432,
  username: process.env.DATABASE_USER || "postgres",
  password: process.env.DATABASE_PASSWORD || "postgres",
  database: process.env.DATABASE_NAME || "grapper_marketplace",
  entities: [__dirname + "/../**/*.entity{.ts,.js}"],
  // Additive back-office migrations require review; a dev-server restart must
  // not silently apply proposed schema changes to the owner's database.
  synchronize: process.env.NODE_ENV === "development" &&
    process.env.DATABASE_SYNCHRONIZE === "true",
  logging: process.env.NODE_ENV === "development",
  migrations: [__dirname + "/../infrastructure/database/migrations/*{.ts,.js}"],
  migrationsRun: false,
}));
