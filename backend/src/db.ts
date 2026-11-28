import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Goal, Task, User } from './types.js';
import { hashPassword } from './auth.js';

// Force Node.js DNS resolution to prioritize IPv4 over IPv6
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {}

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'goals_and_tasks.json');
const SEED_FILE = path.join(DATA_DIR, 'seed_data.json');
const TEMPLATE_SEED_FILE = path.join(__dirname, '..', 'seed_template', 'seed_data.json');

export const DEFAULT_USER_ID = 'user-default';

export function getLocalDateString(d: Date = new Date()): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export interface AppDatabaseState {
  users: User[];
  goals: Goal[];
  tasks: Task[];
}

function loadSeedRaw(): { goals: any[]; tasks: any[] } {
  if (fs.existsSync(SEED_FILE)) {
    return JSON.parse(fs.readFileSync(SEED_FILE, 'utf-8'));
  }
  if (fs.existsSync(TEMPLATE_SEED_FILE)) {
    const raw = JSON.parse(fs.readFileSync(TEMPLATE_SEED_FILE, 'utf-8'));
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.copyFileSync(TEMPLATE_SEED_FILE, SEED_FILE);
    } catch {}
    return raw;
  }
  return { goals: [], tasks: [] };
}

function getSeedTaskOrderMap(): Map<string, number> {
  const orderMap = new Map<string, number>();
  try {
    const seedRaw = loadSeedRaw();
    seedRaw.tasks.forEach((t: any, idx: number) => {
      if (t?.id) orderMap.set(t.id, idx);
    });
  } catch {}
  return orderMap;
}

/**
 * Sorts tasks so seeded curriculum items always follow canonical seed_data.json order
 * regardless of DB insertion timestamp, while keeping user-created tasks first.
 */
function sortTasksByCuratedOrder(tasks: Task[], userId: string): Task[] {
  const orderMap = getSeedTaskOrderMap();
  const suffix = userId === DEFAULT_USER_ID ? '' : `-${userId}`;
  const getOrder = (taskId: string): number => {
    const baseId = suffix && taskId.endsWith(suffix)
      ? taskId.slice(0, taskId.length - suffix.length)
      : taskId;
    const idx = orderMap.get(baseId);
    return idx !== undefined ? idx : -1;
  };

  return [...tasks].sort((a, b) => {
    const orderA = getOrder(a.id);
    const orderB = getOrder(b.id);
    if (orderA !== -1 && orderB !== -1) return orderA - orderB;
    if (orderA === -1 && orderB !== -1) return -1;
    if (orderA !== -1 && orderB === -1) return 1;
    return 0;
  });
}

export function createUserDataForUser(userId: string): { goals: Goal[]; tasks: Task[] } {
  const seedRaw = loadSeedRaw();

  const isDefault = userId === DEFAULT_USER_ID;

  const userGoals: Goal[] = seedRaw.goals.map((g: any) => ({
    id: isDefault ? g.id : `${g.id}-${userId}`,
    userId,
    title: g.title,
    description: g.description,
    category: g.category,
    icon: g.icon,
    createdAt: new Date().toISOString()
  }));

  const userTasks: Task[] = seedRaw.tasks.map((t: any) => ({
    id: isDefault ? t.id : `${t.id}-${userId}`,
    userId,
    goalId: isDefault ? t.goalId : `${t.goalId}-${userId}`,
    title: t.title,
    topic: t.topic,
    subtopic: t.subtopic || undefined,
    difficulty: t.difficulty,
    url: t.url,
    duration: t.duration,
    completed: Boolean(t.completed),
    completedAt: t.completed ? new Date().toISOString() : null,
    completedDate: t.completed ? getLocalDateString(new Date()) : null,
    createdAt: new Date().toISOString(),
    isImportant: Boolean(t.isImportant),
    description: t.description || undefined,
    notes: t.notes || undefined
  }));

  return { goals: userGoals, tasks: userTasks };
}

// Database Manager supporting both Supabase (PostgreSQL) and Local JSON file
class Database {
  private pool: pg.Pool | null = null;
  private stateFile: string;
  private state: AppDatabaseState = { users: [], goals: [], tasks: [] };
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(stateFile: string) {
    this.stateFile = stateFile;
    const dbUrl = process.env.DATABASE_URL;
    if (dbUrl) {
      console.log('Connecting to PostgreSQL / Supabase Database...');
      this.pool = new Pool({
        connectionString: dbUrl,
        ssl: {
          rejectUnauthorized: false
        },
        connectionTimeoutMillis: 10000,
        idleTimeoutMillis: 30000,
        max: 10
      });
    }
  }

  public isPostgres(): boolean {
    return this.pool !== null;
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      try {
        if (this.pool) {
          await this.initPostgres();
        } else {
          this.initJson();
        }
        this.initialized = true;
      } catch (err: any) {
        console.error('❌ Database initialization error:', err.message || err);
        if (this.pool) {
          console.log('🔄 Fallback: Initializing local JSON database so API stays online and functional.');
          this.pool = null;
          this.initJson();
          this.initialized = true;
        }
      } finally {
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  // --- POSTGRES / SUPABASE IMPLEMENTATION ---
  private async initPostgres(): Promise<void> {
    if (!this.pool) return;
    try {
      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id VARCHAR(64) PRIMARY KEY,
          name VARCHAR(255) NOT NULL,
          email VARCHAR(255) UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          salt TEXT NOT NULL,
          created_at TIMESTAMPTZ DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS goals (
          id VARCHAR(64) PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          title VARCHAR(255) NOT NULL,
          description TEXT,
          category VARCHAR(100) DEFAULT 'Career',
          icon VARCHAR(50) DEFAULT 'Target',
          created_at TIMESTAMPTZ DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS tasks (
          id VARCHAR(64) PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          goal_id VARCHAR(64) NOT NULL,
          title VARCHAR(255) NOT NULL,
          topic VARCHAR(100) DEFAULT 'General',
          difficulty VARCHAR(20),
          url TEXT,
          duration INT,
          completed BOOLEAN DEFAULT FALSE,
          completed_at TIMESTAMPTZ,
          completed_date VARCHAR(20),
          created_at TIMESTAMPTZ DEFAULT NOW(),
          subtopic VARCHAR(255),
          is_important BOOLEAN DEFAULT FALSE,
          description TEXT,
          notes TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_tasks_user_goal ON tasks(user_id, goal_id);
        CREATE INDEX IF NOT EXISTS idx_tasks_completed ON tasks(user_id, completed, completed_date);

        ALTER TABLE tasks ADD COLUMN IF NOT EXISTS subtopic VARCHAR(255);
        ALTER TABLE tasks ADD COLUMN IF NOT EXISTS is_important BOOLEAN DEFAULT FALSE;
        ALTER TABLE tasks ADD COLUMN IF NOT EXISTS description TEXT;
        ALTER TABLE tasks ADD COLUMN IF NOT EXISTS notes TEXT;
      `);

      // Seed default user in Postgres if empty
      const userCheck = await this.pool.query('SELECT COUNT(*) FROM users');
      const count = parseInt(userCheck.rows[0].count, 10);
      if (count === 0) {
        console.log('Postgres users table is empty. Initializing default user and roadmap...');
        const { hash, salt } = hashPassword('password123');
        const defaultUser: User = {
          id: DEFAULT_USER_ID,
          name: 'Yuvanesh',
          email: 'yuvanesh@example.com',
          passwordHash: hash,
          salt,
          createdAt: new Date().toISOString()
        };

        // DIRECT INSERT: Do NOT call this.addUser() here to avoid recursive init() deadlock!
        await this.pool.query(
          `INSERT INTO users (id, name, email, password_hash, salt, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (id) DO NOTHING`,
          [defaultUser.id, defaultUser.name, defaultUser.email, defaultUser.passwordHash, defaultUser.salt, defaultUser.createdAt]
        );

        const { goals, tasks } = createUserDataForUser(DEFAULT_USER_ID);
        for (const g of goals) {
          // DIRECT INSERT: Do NOT call this.addGoal() here to avoid recursive init() deadlock!
          await this.pool.query(
            `INSERT INTO goals (id, user_id, title, description, category, icon, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description, category = EXCLUDED.category, icon = EXCLUDED.icon`,
            [g.id, g.userId, g.title, g.description, g.category, g.icon, g.createdAt]
          );
        }

        await this.batchInsertTasks(tasks);
        console.log('✅ Postgres successfully seeded with default user and roadmaps.');
      } else {
        // Query all existing users in Postgres and sync roadmaps for EVERY user
        const allUsersRes = await this.pool.query('SELECT id FROM users');
        const userIds: string[] = allUsersRes.rows.map(r => r.id);
        if (!userIds.includes(DEFAULT_USER_ID)) userIds.push(DEFAULT_USER_ID);

        console.log(`Syncing roadmap tasks for ${userIds.length} user(s) into Postgres (preserving completion status)...`);
        for (const uid of userIds) {
          const { goals, tasks } = createUserDataForUser(uid);
          for (const g of goals) {
            await this.pool.query(
              `INSERT INTO goals (id, user_id, title, description, category, icon, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7)
               ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description, category = EXCLUDED.category, icon = EXCLUDED.icon`,
              [g.id, g.userId, g.title, g.description, g.category, g.icon, g.createdAt]
            );
          }
          await this.batchInsertTasks(tasks);
        }
        console.log(`✅ Successfully synced curriculum roadmap for all ${userIds.length} existing user(s).`);
      }
    } catch (err: any) {
      console.error('❌ Error initializing PostgreSQL tables:', err.message);
      if (err.code === 'ENETUNREACH' || err.message?.includes('ENETUNREACH')) {
        console.error('⚠️ IPv6 ENETUNREACH detected: Render free containers cannot route to Supabase direct IPv6.');
        console.error('👉 FIX: In Supabase -> Project Settings -> Database -> Connection String, select "Session Pooler" (port 6543, e.g. aws-0-[region].pooler.supabase.com:6543) which has full IPv4 support!');
      }
      throw err;
    }
  }

  public async batchInsertTasks(tasks: Task[]): Promise<void> {
    if (!this.pool || tasks.length === 0) return;
    const chunkSize = 25;
    for (let i = 0; i < tasks.length; i += chunkSize) {
      const chunk = tasks.slice(i, i + chunkSize);
      const values: any[] = [];
      const rowsSql = chunk.map((t, idx) => {
        const offset = idx * 16;
        values.push(
          t.id,
          t.userId,
          t.goalId,
          t.title,
          t.topic,
          t.difficulty || null,
          t.url || null,
          t.duration || null,
          t.completed,
          t.completedAt,
          t.completedDate,
          t.createdAt,
          t.subtopic || null,
          Boolean(t.isImportant),
          t.description || null,
          t.notes || null
        );
        return `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11}, $${offset + 12}, $${offset + 13}, $${offset + 14}, $${offset + 15}, $${offset + 16})`;
      }).join(', ');

      const query = `
        INSERT INTO tasks (id, user_id, goal_id, title, topic, difficulty, url, duration, completed, completed_at, completed_date, created_at, subtopic, is_important, description, notes)
        VALUES ${rowsSql}
        ON CONFLICT (id) DO UPDATE SET
          title = EXCLUDED.title,
          topic = EXCLUDED.topic,
          difficulty = EXCLUDED.difficulty,
          url = EXCLUDED.url,
          duration = EXCLUDED.duration,
          subtopic = EXCLUDED.subtopic,
          is_important = EXCLUDED.is_important,
          description = EXCLUDED.description,
          notes = EXCLUDED.notes;
      `;
      await this.pool.query(query, values);
    }
  }

  // --- LOCAL JSON FILE IMPLEMENTATION ---
  private initJson(): void {
    try {
      const dir = path.dirname(this.stateFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      if (!fs.existsSync(SEED_FILE) && fs.existsSync(TEMPLATE_SEED_FILE)) {
        try {
          fs.copyFileSync(TEMPLATE_SEED_FILE, SEED_FILE);
        } catch {}
      }

      if (fs.existsSync(this.stateFile)) {
        const raw = fs.readFileSync(this.stateFile, 'utf-8');
        this.state = JSON.parse(raw);
        if (!this.state.users || this.state.users.length === 0) {
          this.initDefaultUserJson();
        } else {
          this.syncJsonFromSeed();
        }
      } else {
        this.initDefaultUserJson();
      }
    } catch (err) {
      console.warn('DB initialization error, creating clean state:', err);
      this.initDefaultUserJson();
    }
  }

  private initDefaultUserJson(): void {
    const { hash, salt } = hashPassword('password123');
    const defaultUser: User = {
      id: DEFAULT_USER_ID,
      name: 'Yuvanesh',
      email: 'yuvanesh@example.com',
      passwordHash: hash,
      salt,
      createdAt: new Date().toISOString()
    };

    const { goals, tasks } = createUserDataForUser(DEFAULT_USER_ID);

    this.state = {
      users: [defaultUser],
      goals,
      tasks
    };
    this.persistJson();
  }

  private persistJson(): void {
    try {
      const dir = path.dirname(this.stateFile);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const tempPath = `${this.stateFile}.tmp.${Date.now()}`;
      const jsonContent = JSON.stringify(this.state, null, 2);
      fs.writeFileSync(tempPath, jsonContent, 'utf-8');
      fs.renameSync(tempPath, this.stateFile);

      const backupPath = `${this.stateFile}.bak`;
      fs.writeFileSync(backupPath, jsonContent, 'utf-8');
    } catch (err) {
      console.error('Error persisting database:', err);
    }
  }

  public syncJsonFromSeed(): { updated: number; added: number; userCount: number } {
    let updated = 0;
    let added = 0;

    const usersToSync = this.state.users && this.state.users.length > 0
      ? this.state.users
      : [{ id: DEFAULT_USER_ID } as User];

    for (const u of usersToSync) {
      const { goals, tasks } = createUserDataForUser(u.id);

      // Ensure goals exist and have latest metadata for this user
      for (const g of goals) {
        const existingGoalIdx = this.state.goals.findIndex(
          eg => eg.id === g.id && (eg.userId === u.id || (!eg.userId && u.id === DEFAULT_USER_ID))
        );
        if (existingGoalIdx >= 0) {
          this.state.goals[existingGoalIdx] = {
            ...this.state.goals[existingGoalIdx],
            title: g.title,
            description: g.description,
            category: g.category,
            icon: g.icon
          };
        } else {
          this.state.goals.push(g);
        }
      }

      // Map tasks belonging to this user
      const taskMap = new Map<string, Task>();
      this.state.tasks
        .filter(t => t.userId === u.id || (!t.userId && u.id === DEFAULT_USER_ID))
        .forEach(t => taskMap.set(t.id, t));

      for (const t of tasks) {
        const existing = taskMap.get(t.id);
        if (existing) {
          existing.title = t.title;
          existing.topic = t.topic;
          existing.difficulty = t.difficulty;
          existing.url = t.url;
          existing.duration = t.duration;
          existing.subtopic = t.subtopic;
          existing.isImportant = t.isImportant;
          existing.description = t.description;
          existing.notes = t.notes;
          updated++;
        } else {
          this.state.tasks.push(t);
          taskMap.set(t.id, t);
          added++;
        }
      }
    }

    if (updated > 0 || added > 0) {
      this.persistJson();
    }

    return { updated, added, userCount: usersToSync.length };
  }

  public async syncRoadmap(): Promise<{ total: number; userCount: number }> {
    await this.init();
    if (this.pool) {
      const allUsersRes = await this.pool.query('SELECT id FROM users');
      const userIds: string[] = allUsersRes.rows.map(r => r.id);
      if (!userIds.includes(DEFAULT_USER_ID)) userIds.push(DEFAULT_USER_ID);

      let totalTasksSynced = 0;
      for (const uid of userIds) {
        const { goals, tasks } = createUserDataForUser(uid);
        for (const g of goals) {
          await this.pool.query(
            `INSERT INTO goals (id, user_id, title, description, category, icon, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description, category = EXCLUDED.category, icon = EXCLUDED.icon`,
            [g.id, g.userId, g.title, g.description, g.category, g.icon, g.createdAt]
          );
        }
        await this.batchInsertTasks(tasks);
        totalTasksSynced += tasks.length;
      }
      return { total: totalTasksSynced, userCount: userIds.length };
    } else {
      const res = this.syncJsonFromSeed();
      return { total: res.updated + res.added, userCount: res.userCount };
    }
  }

  // --- UNIFIED DATA ACCESS METHODS ---
  public async getUserByEmail(email: string): Promise<User | null> {
    await this.init();
    const cleanEmail = email.trim().toLowerCase();
    if (this.pool) {
      const res = await this.pool.query(
        'SELECT id, name, email, password_hash as "passwordHash", salt, created_at as "createdAt" FROM users WHERE LOWER(email) = $1',
        [cleanEmail]
      );
      return res.rows[0] || null;
    }
    return this.state.users.find(u => u.email.toLowerCase() === cleanEmail) || null;
  }

  public async getUserById(id: string): Promise<User | null> {
    await this.init();
    if (this.pool) {
      const res = await this.pool.query(
        'SELECT id, name, email, password_hash as "passwordHash", salt, created_at as "createdAt" FROM users WHERE id = $1',
        [id]
      );
      return res.rows[0] || null;
    }
    return this.state.users.find(u => u.id === id) || null;
  }

  public async addUser(user: User): Promise<void> {
    await this.init();
    if (this.pool) {
      await this.pool.query(
        'INSERT INTO users (id, name, email, password_hash, salt, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
        [user.id, user.name, user.email, user.passwordHash, user.salt, user.createdAt]
      );
      return;
    }
    this.state.users.push(user);
    this.persistJson();
  }

  public async getGoals(userId: string): Promise<Goal[]> {
    await this.init();
    if (this.pool) {
      const res = await this.pool.query(
        'SELECT id, user_id as "userId", title, description, category, icon, created_at as "createdAt" FROM goals WHERE user_id = $1 ORDER BY created_at ASC',
        [userId]
      );
      // Auto-provision if registered user exists but has 0 goals seeded
      if (res.rows.length === 0 && userId !== DEFAULT_USER_ID) {
        const { goals, tasks } = createUserDataForUser(userId);
        for (const g of goals) {
          await this.addGoal(g);
        }
        await this.batchInsertTasks(tasks);
        const refetch = await this.pool.query(
          'SELECT id, user_id as "userId", title, description, category, icon, created_at as "createdAt" FROM goals WHERE user_id = $1 ORDER BY created_at ASC',
          [userId]
        );
        return refetch.rows;
      }

      // Check if user has MLA-C02 tasks seeded (e.g. for existing users)
      const targetAwsGoalId = userId === DEFAULT_USER_ID ? 'goal-aws' : `goal-aws-${userId}`;
      const awsTaskCount = await this.pool.query(
        "SELECT COUNT(*) FROM tasks WHERE goal_id = $1 AND user_id = $2",
        [targetAwsGoalId, userId]
      );
      if (parseInt(awsTaskCount.rows[0].count, 10) === 0) {
        const { tasks: freshTasks } = createUserDataForUser(userId);
        const awsTasks = freshTasks.filter(t => t.goalId === targetAwsGoalId);
        if (awsTasks.length > 0) {
          await this.batchInsertTasks(awsTasks);
        }
      }

      return res.rows;
    }

    let goals = this.state.goals.filter(g => g.userId === userId);
    if (goals.length === 0 && userId === DEFAULT_USER_ID) {
      goals = this.state.goals.filter(g => !g.userId || g.userId === DEFAULT_USER_ID);
    }
    // Check if goal-aws tasks exist in JSON state
    const targetAwsGoalId = userId === DEFAULT_USER_ID ? 'goal-aws' : `goal-aws-${userId}`;
    const userAwsTasks = this.state.tasks.filter(t => t.goalId === targetAwsGoalId && (t.userId === userId || (!t.userId && userId === DEFAULT_USER_ID)));
    if (userAwsTasks.length === 0) {
      const { goals: seedGoals, tasks: seedTasks } = createUserDataForUser(userId);
      const awsTasks = seedTasks.filter(t => t.goalId === targetAwsGoalId);
      const awsGoal = seedGoals.find(g => g.id === targetAwsGoalId);
      if (awsGoal) {
        const gIdx = this.state.goals.findIndex(g => g.id === targetAwsGoalId);
        if (gIdx >= 0) {
          this.state.goals[gIdx] = awsGoal;
        } else {
          this.state.goals.push(awsGoal);
        }
      }
      this.state.tasks.push(...awsTasks);
      this.persistJson();
      goals = this.state.goals.filter(g => g.userId === userId || (!g.userId && userId === DEFAULT_USER_ID));
    }

    return goals;
  }

  public async addGoal(goal: Goal): Promise<Goal> {
    await this.init();
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO goals (id, user_id, title, description, category, icon, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [goal.id, goal.userId, goal.title, goal.description, goal.category, goal.icon, goal.createdAt]
      );
      return goal;
    }
    this.state.goals.push(goal);
    this.persistJson();
    return goal;
  }

  public async updateGoal(userId: string, id: string, updates: Partial<Goal>): Promise<Goal | null> {
    await this.init();
    if (this.pool) {
      const res = await this.pool.query(
        `UPDATE goals 
         SET title = COALESCE($3, title), 
             description = COALESCE($4, description), 
             category = COALESCE($5, category), 
             icon = COALESCE($6, icon)
         WHERE id = $1 AND user_id = $2
         RETURNING id, user_id as "userId", title, description, category, icon, created_at as "createdAt"`,
        [id, userId, updates.title || null, updates.description || null, updates.category || null, updates.icon || null]
      );
      return res.rows[0] || null;
    }

    const idx = this.state.goals.findIndex(g => g.id === id && (g.userId === userId || (!g.userId && userId === DEFAULT_USER_ID)));
    if (idx === -1) return null;
    this.state.goals[idx] = { ...this.state.goals[idx], ...updates, userId };
    this.persistJson();
    return this.state.goals[idx];
  }

  public async deleteGoal(userId: string, id: string): Promise<boolean> {
    await this.init();
    if (this.pool) {
      const res = await this.pool.query('DELETE FROM goals WHERE id = $1 AND user_id = $2', [id, userId]);
      if (res.rowCount && res.rowCount > 0) {
        await this.pool.query('DELETE FROM tasks WHERE goal_id = $1 AND user_id = $2', [id, userId]);
        return true;
      }
      return false;
    }

    const initLen = this.state.goals.length;
    this.state.goals = this.state.goals.filter(g => !(g.id === id && (g.userId === userId || (!g.userId && userId === DEFAULT_USER_ID))));
    if (this.state.goals.length === initLen) return false;
    this.state.tasks = this.state.tasks.filter(t => !(t.goalId === id && (t.userId === userId || (!t.userId && userId === DEFAULT_USER_ID))));
    this.persistJson();
    return true;
  }

  public async getTasks(userId: string, filters: { goalId?: string; topic?: string; completed?: boolean; search?: string } = {}): Promise<Task[]> {
    await this.init();
    if (this.pool) {
      let query = `
        SELECT id, user_id as "userId", goal_id as "goalId", title, topic, difficulty, url, duration, completed, completed_at as "completedAt", completed_date as "completedDate", created_at as "createdAt", subtopic, is_important as "isImportant", description, notes
        FROM tasks
        WHERE user_id = $1
      `;
      const values: any[] = [userId];

      if (filters.goalId) {
        values.push(filters.goalId);
        query += ` AND goal_id = $${values.length}`;
      }
      if (filters.topic) {
        values.push(filters.topic.toLowerCase());
        query += ` AND LOWER(topic) = $${values.length}`;
      }
      if (filters.completed !== undefined) {
        values.push(filters.completed);
        query += ` AND completed = $${values.length}`;
      }
      if (filters.search) {
        values.push(`%${filters.search.toLowerCase()}%`);
        query += ` AND (LOWER(title) LIKE $${values.length} OR LOWER(topic) LIKE $${values.length} OR LOWER(COALESCE(subtopic, '')) LIKE $${values.length})`;
      }

      query += ' ORDER BY created_at ASC';
      const res = await this.pool.query(query, values);
      return sortTasksByCuratedOrder(res.rows, userId);
    }

    let tasks = this.state.tasks.filter(t => t.userId === userId || (!t.userId && userId === DEFAULT_USER_ID));
    if (filters.goalId) tasks = tasks.filter(t => t.goalId === filters.goalId);
    if (filters.topic) tasks = tasks.filter(t => t.topic.toLowerCase() === filters.topic!.toLowerCase());
    if (filters.completed !== undefined) tasks = tasks.filter(t => t.completed === filters.completed);
    if (filters.search) {
      const q = filters.search.toLowerCase();
      tasks = tasks.filter(t => t.title.toLowerCase().includes(q) || t.topic.toLowerCase().includes(q) || (t.subtopic && t.subtopic.toLowerCase().includes(q)));
    }
    return sortTasksByCuratedOrder(tasks, userId);
  }

  public async addTask(task: Task): Promise<Task> {
    await this.init();
    if (this.pool) {
      await this.pool.query(
        `INSERT INTO tasks (id, user_id, goal_id, title, topic, difficulty, url, duration, completed, completed_at, completed_date, created_at, subtopic, is_important, description, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT (id) DO NOTHING`,
        [
          task.id,
          task.userId,
          task.goalId,
          task.title,
          task.topic,
          task.difficulty || null,
          task.url || null,
          task.duration || null,
          task.completed,
          task.completedAt,
          task.completedDate,
          task.createdAt,
          task.subtopic || null,
          Boolean(task.isImportant),
          task.description || null,
          task.notes || null
        ]
      );
      return task;
    }

    this.state.tasks.unshift(task);
    this.persistJson();
    return task;
  }

  public async toggleTask(userId: string, id: string): Promise<Task | null> {
    await this.init();
    if (this.pool) {
      const checkRes = await this.pool.query(
        'SELECT completed FROM tasks WHERE id = $1 AND user_id = $2',
        [id, userId]
      );
      if (checkRes.rows.length === 0) return null;

      const isCompleted = checkRes.rows[0].completed;
      const now = new Date();
      const todayStr = getLocalDateString(now);

      const newCompleted = !isCompleted;
      const newCompletedAt = newCompleted ? now.toISOString() : null;
      const newCompletedDate = newCompleted ? todayStr : null;

      const updateRes = await this.pool.query(
        `UPDATE tasks 
         SET completed = $1, completed_at = $2, completed_date = $3
         WHERE id = $4 AND user_id = $5
         RETURNING id, user_id as "userId", goal_id as "goalId", title, topic, difficulty, url, duration, completed, completed_at as "completedAt", completed_date as "completedDate", created_at as "createdAt", subtopic, is_important as "isImportant", description, notes`,
        [newCompleted, newCompletedAt, newCompletedDate, id, userId]
      );
      return updateRes.rows[0] || null;
    }

    const idx = this.state.tasks.findIndex(t => t.id === id && (t.userId === userId || (!t.userId && userId === DEFAULT_USER_ID)));
    if (idx === -1) return null;
    const task = this.state.tasks[idx];
    const now = new Date();
    const todayStr = getLocalDateString(now);

    if (!task.completed) {
      task.completed = true;
      task.completedAt = now.toISOString();
      task.completedDate = todayStr;
    } else {
      task.completed = false;
      task.completedAt = null;
      task.completedDate = null;
    }
    this.persistJson();
    return task;
  }

  public async updateTask(userId: string, id: string, updates: Partial<Task>): Promise<Task | null> {
    await this.init();
    if (this.pool) {
      const current = await this.pool.query(
        'SELECT * FROM tasks WHERE id = $1 AND user_id = $2',
        [id, userId]
      );
      if (current.rows.length === 0) return null;

      const row = current.rows[0];
      const now = new Date();
      let completedAt = row.completed_at;
      let completedDate = row.completed_date;

      if (updates.completed !== undefined) {
        if (updates.completed && !row.completed) {
          completedAt = now.toISOString();
          completedDate = getLocalDateString(now);
        } else if (!updates.completed) {
          completedAt = null;
          completedDate = null;
        }
      }

      const res = await this.pool.query(
        `UPDATE tasks 
         SET title = COALESCE($1, title),
             topic = COALESCE($2, topic),
             difficulty = COALESCE($3, difficulty),
             url = COALESCE($4, url),
             duration = COALESCE($5, duration),
             completed = COALESCE($6, completed),
             completed_at = $7,
             completed_date = $8
         WHERE id = $9 AND user_id = $10
         RETURNING id, user_id as "userId", goal_id as "goalId", title, topic, difficulty, url, duration, completed, completed_at as "completedAt", completed_date as "completedDate", created_at as "createdAt", subtopic, is_important as "isImportant", description, notes`,
        [
          updates.title || null,
          updates.topic || null,
          updates.difficulty || null,
          updates.url || null,
          updates.duration || null,
          updates.completed !== undefined ? updates.completed : null,
          completedAt,
          completedDate,
          id,
          userId
        ]
      );
      return res.rows[0] || null;
    }

    const idx = this.state.tasks.findIndex(t => t.id === id && (t.userId === userId || (!t.userId && userId === DEFAULT_USER_ID)));
    if (idx === -1) return null;
    const task = this.state.tasks[idx];
    const now = new Date();
    let completedAt = task.completedAt;
    let completedDate = task.completedDate;

    if (updates.completed !== undefined) {
      if (updates.completed && !task.completed) {
        completedAt = now.toISOString();
        completedDate = getLocalDateString(now);
      } else if (!updates.completed) {
        completedAt = null;
        completedDate = null;
      }
    }

    this.state.tasks[idx] = { ...task, ...updates, userId, completedAt, completedDate };
    this.persistJson();
    return this.state.tasks[idx];
  }

  public async deleteTask(userId: string, id: string): Promise<boolean> {
    await this.init();
    if (this.pool) {
      const res = await this.pool.query(
        'DELETE FROM tasks WHERE id = $1 AND user_id = $2',
        [id, userId]
      );
      return res.rowCount !== null && res.rowCount > 0;
    }

    const initLen = this.state.tasks.length;
    this.state.tasks = this.state.tasks.filter(t => !(t.id === id && (t.userId === userId || (!t.userId && userId === DEFAULT_USER_ID))));
    if (this.state.tasks.length === initLen) return false;
    this.persistJson();
    return true;
  }

  public async resetSeed(): Promise<void> {
    await this.init();
    if (this.pool) {
      await this.pool.query('DELETE FROM tasks WHERE user_id = $1', [DEFAULT_USER_ID]);
      await this.pool.query('DELETE FROM goals WHERE user_id = $1', [DEFAULT_USER_ID]);
      const { goals, tasks } = createUserDataForUser(DEFAULT_USER_ID);
      for (const g of goals) {
        await this.addGoal(g);
      }
      await this.batchInsertTasks(tasks);
      return;
    }
    this.initDefaultUserJson();
  }

  public async exportData(): Promise<AppDatabaseState> {
    await this.init();
    if (this.pool) {
      const usersRes = await this.pool.query('SELECT id, name, email, password_hash as "passwordHash", salt, created_at as "createdAt" FROM users');
      const goalsRes = await this.pool.query('SELECT id, user_id as "userId", title, description, category, icon, created_at as "createdAt" FROM goals');
      const tasksRes = await this.pool.query('SELECT id, user_id as "userId", goal_id as "goalId", title, topic, difficulty, url, duration, completed, completed_at as "completedAt", completed_date as "completedDate", created_at as "createdAt" FROM tasks');
      return {
        users: usersRes.rows,
        goals: goalsRes.rows,
        tasks: tasksRes.rows
      };
    }
    return this.state;
  }

  public async importData(newState: AppDatabaseState): Promise<void> {
    await this.init();
    if (this.pool) {
      await this.pool.query('TRUNCATE tasks, goals, users CASCADE');
      for (const u of newState.users) {
        await this.addUser(u);
      }
      for (const g of newState.goals) {
        await this.addGoal(g);
      }
      await this.batchInsertTasks(newState.tasks);
      return;
    }
    this.state = newState;
    this.persistJson();
  }
}

export const db = new Database(STATE_FILE);
