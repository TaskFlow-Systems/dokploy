import { quoteShellArg } from "@dokploy/server";
import {
	DATABASE_IDENTIFIER_MESSAGE,
	DATABASE_IDENTIFIER_REGEX,
} from "@dokploy/server/db/schema";
import { TRPCError } from "@trpc/server";

const quoteSqlLiteral = (value: string) => `'${value.replace(/'/g, "''")}'`;

const quotePostgresIdentifier = (value: string) =>
	`"${value.replace(/"/g, '""')}"`;

const assertSafeDatabaseIdentifier = (value: string) => {
	if (!DATABASE_IDENTIFIER_REGEX.test(value)) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: DATABASE_IDENTIFIER_MESSAGE,
		});
	}
	return value;
};

export const buildPostgresPasswordChangeCommand = ({
	databaseName,
	databaseUser,
	password,
}: {
	databaseName: string;
	databaseUser: string;
	password: string;
}) => {
	const safeDatabaseUser = assertSafeDatabaseIdentifier(databaseUser);
	const safeDatabaseName = assertSafeDatabaseIdentifier(databaseName);
	const sql = `ALTER USER ${quotePostgresIdentifier(safeDatabaseUser)} WITH PASSWORD ${quoteSqlLiteral(password)};`;
	// psql connects to a database named like the user when `-d` is missing, and
	// that one does not exist when the user is not called like the database.
	return `docker exec "$CONTAINER_ID" psql -U ${quoteShellArg(safeDatabaseUser)} -d ${quoteShellArg(safeDatabaseName)} -c ${quoteShellArg(sql)}`;
};

export const buildMysqlPasswordChangeCommand = ({
	client,
	databaseRootPassword,
	targetUser,
	password,
}: {
	client: "mariadb" | "mysql";
	databaseRootPassword: string;
	targetUser: string;
	password: string;
}) => {
	const safeTargetUser = assertSafeDatabaseIdentifier(targetUser);
	const quotedPassword = quoteSqlLiteral(password);
	// The images create 'root'@'%' and 'root'@'localhost'; clients inside the
	// container, backups included, log in as the second one.
	const sql =
		safeTargetUser === "root"
			? `ALTER USER IF EXISTS 'root'@'%' IDENTIFIED BY ${quotedPassword}, 'root'@'localhost' IDENTIFIED BY ${quotedPassword}; FLUSH PRIVILEGES;`
			: `ALTER USER ${quoteSqlLiteral(safeTargetUser)}@'%' IDENTIFIED BY ${quotedPassword}; FLUSH PRIVILEGES;`;
	// A failed command's text is returned in the error; there the root password
	// only appears as an env assignment, which redactSensitiveText masks. TCP
	// reaches 'root'@'%' when an earlier version changed only that account.
	const clientCommand = `if ${client} -u root -p"$DOKPLOY_DB_PASSWORD" -e "SELECT 1" >/dev/null 2>&1; then set --; else set -- -h 127.0.0.1; fi; ${client} "$@" -u root -p"$DOKPLOY_DB_PASSWORD" -e ${quoteShellArg(sql)}`;
	return `docker exec -e DOKPLOY_DB_PASSWORD=${quoteShellArg(databaseRootPassword)} "$CONTAINER_ID" sh -c ${quoteShellArg(clientCommand)}`;
};

export const buildMongoPasswordChangeCommand = ({
	databasePassword,
	databaseUser,
	password,
}: {
	databasePassword: string;
	databaseUser: string;
	password: string;
}) => {
	const js = `db.getSiblingDB("admin").changeUserPassword(${JSON.stringify(databaseUser)}, ${JSON.stringify(password)})`;
	// mongosh reads `-p -x` as a flag with no value followed by an option, and a
	// password may start with `-`. Only the `=` form takes any value.
	const clientCommand = `mongosh --username=${quoteShellArg(databaseUser)} --password="$DOKPLOY_DB_PASSWORD" --authenticationDatabase admin --eval ${quoteShellArg(js)}`;
	return `docker exec -e DOKPLOY_DB_PASSWORD=${quoteShellArg(databasePassword)} "$CONTAINER_ID" sh -c ${quoteShellArg(clientCommand)}`;
};
