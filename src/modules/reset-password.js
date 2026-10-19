import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createClient } from "@supabase/supabase-js";

const currentDir = dirname(fileURLToPath(import.meta.url));
dotenv.config({
  path: resolve(currentDir, "../../.env"),
});

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!supabaseUrl || !supabaseKey) {
  throw new Error(
    "Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in server/.env",
  );
}

const supabase = createClient(supabaseUrl, supabaseKey);

async function resetPassword() {
  const email = "arnav.kommonschool@gmail.com";
  const newPassword = "12345678";

  const { data: usersData, error: listError } =
    await supabase.auth.admin.listUsers();

  if (listError) throw listError;

  const user = usersData.users.find((u) => u.email?.toLowerCase() === email);

  if (!user) {
    throw new Error("User not found.");
  }

  const { error } = await supabase.auth.admin.updateUserById(user.id, {
    password: newPassword,
  });

  if (error) throw error;

  console.log(`Password updated for ${email}`);
}

resetPassword().catch(console.error);
