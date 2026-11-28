import { beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { taskService } from '../src/services/taskService.js';

const app = createApp();

describe('Goal-Based Tasks & Daily Tracking API with Auth', () => {
  beforeEach(async () => {
    await taskService.resetSeed();
  });

  describe('Health Endpoint', () => {
    it('GET /health returns healthy status', async () => {
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('healthy');
    });
  });

  describe('Authentication API', () => {
    it('POST /api/auth/register creates a new user with individual seeded goals & tasks', async () => {
      const newUser = {
        name: 'Alex Developer',
        email: 'alex@example.com',
        password: 'securepassword123'
      };

      const res = await request(app).post('/api/auth/register').send(newUser);
      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.user.email).toBe(newUser.email);
      expect(res.body.data.token).toBeDefined();

      // Check that new user has their own seeded DSA goal and 179 tasks
      const token = res.body.data.token;
      const goalsRes = await request(app)
        .get('/api/goals')
        .set('Authorization', `Bearer ${token}`);
      expect(goalsRes.status).toBe(200);
      expect(goalsRes.body.count).toBeGreaterThanOrEqual(2);

      const dsaGoal = goalsRes.body.data.find((g: any) => g.title.includes('DSA'));
      expect(dsaGoal).toBeDefined();

      const tasksRes = await request(app)
        .get('/api/tasks')
        .query({ goalId: dsaGoal.id })
        .set('Authorization', `Bearer ${token}`);
      expect(tasksRes.status).toBe(200);
      expect(tasksRes.body.count).toBe(179);
    });

    it('POST /api/auth/login logs in existing default user', async () => {
      const res = await request(app).post('/api/auth/login').send({
        email: 'yuvanesh@example.com',
        password: 'password123'
      });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.user.name).toBe('Yuvanesh');
      expect(res.body.data.token).toBeDefined();
    });

    it('GET /api/auth/me returns authenticated user profile', async () => {
      const loginRes = await request(app).post('/api/auth/login').send({
        email: 'yuvanesh@example.com',
        password: 'password123'
      });
      const token = loginRes.body.data.token;

      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${token}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.data.email).toBe('yuvanesh@example.com');
    });
  });

  describe('Goals API', () => {
    it('GET /api/goals returns initial goals (DSA & AWS)', async () => {
      const res = await request(app).get('/api/goals');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.count).toBeGreaterThanOrEqual(2);
      expect(res.body.data.some((g: any) => g.title.includes('DSA'))).toBe(true);
    });

    it('POST /api/goals creates a custom goal', async () => {
      const newGoal = {
        title: 'Master System Design & Microservices',
        description: 'Read Designing Data-Intensive Applications & Alex Xu books',
        category: 'System Design',
        icon: 'Server'
      };

      const res = await request(app).post('/api/goals').send(newGoal);
      expect(res.status).toBe(201);
      expect(res.body.data.title).toBe(newGoal.title);
      expect(res.body.data.id).toBeDefined();
    });
  });

  describe('Tasks API with 179 DSA questions', () => {
    it('GET /api/tasks?goalId=goal-dsa returns all 179 DSA questions including 12 Greedy problems', async () => {
      const res = await request(app)
        .get('/api/tasks')
        .query({ goalId: 'goal-dsa' });

      expect(res.status).toBe(200);
      expect(res.body.count).toBe(179);
      expect(res.body.data[0].topic).toBeDefined();

      const greedyTasks = res.body.data.filter((t: any) => t.topic === 'Greedy');
      expect(greedyTasks.length).toBe(12);
      expect(greedyTasks[0].title).toBe('Assign Cookies');
      expect(greedyTasks[greedyTasks.length - 1].title).toBe('Candy');
    });

    it('GET /api/tasks?goalId=goal-aws returns all 188 AWS MLA-C02 tasks (107 exam skills + 81 in-scope services)', async () => {
      const res = await request(app)
        .get('/api/tasks')
        .query({ goalId: 'goal-aws' });

      expect(res.status).toBe(200);
      expect(res.body.count).toBe(188);
      expect(res.body.data[0].notes).toBeDefined();
      expect(res.body.data[0].subtopic).toBeDefined();
    });

    it('POST /api/tasks/:id/toggle toggles task completion and records completedDate', async () => {
      // Find an incomplete task
      const incompleteTask = (await taskService.getTasks('user-default', { completed: false }))[0];
      expect(incompleteTask).toBeDefined();

      const res = await request(app).post(`/api/tasks/${incompleteTask.id}/toggle`);
      expect(res.status).toBe(200);
      expect(res.body.data.completed).toBe(true);
      expect(res.body.data.completedDate).toBeDefined();
    });

    it('POST /api/tasks adds a new task under a goal', async () => {
      const newTask = {
        goalId: 'goal-aws',
        title: 'Complete AWS Cloud Practitioner Practice Exam 2',
        topic: 'Practice Exams',
        difficulty: 'Medium'
      };

      const res = await request(app).post('/api/tasks').send(newTask);
      expect(res.status).toBe(201);
      expect(res.body.data.title).toBe(newTask.title);
      expect(res.body.data.completed).toBe(false);
    });
  });

  describe('Daily Tracking & Summary API', () => {
    it('GET /api/daily-activity returns completed items grouped by date', async () => {
      const res = await request(app).get('/api/daily-activity');
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.data)).toBe(true);
      if (res.body.data.length > 0) {
        expect(res.body.data[0].date).toBeDefined();
        expect(res.body.data[0].items.length).toBeGreaterThan(0);
      }
    });

    it('GET /api/summary returns overall progress and today completion stats', async () => {
      const res = await request(app).get('/api/summary');
      expect(res.status).toBe(200);
      expect(res.body.data.totalGoals).toBeGreaterThanOrEqual(2);
      expect(res.body.data.totalTasks).toBeGreaterThanOrEqual(179);
      expect(res.body.data.completedTodayCount).toBeDefined();
      expect(res.body.data.goalStats).toBeDefined();
    });
  });
});
