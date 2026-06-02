import pool from '../../lib/db';

export default async function handler(req, res) {
    try {
        const client = await pool.connect();
        const result = await client.query('SELECT NOW() as time');
        client.release();

        res.status(200).json({
            status: 'healthy',
            database: 'connected',
            time: result.rows[0].time
        });
    } catch (error) {
        res.status(500).json({
            status: 'unhealthy',
            database: 'disconnected',
            error: error.message
        });
    }
}