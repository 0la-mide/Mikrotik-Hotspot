import pool from '../../../lib/db';

export default async function handler(req, res) {
    // Set CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    // GET - Fetch users
    if (req.method === 'GET') {
        const { table, stats } = req.query;

        try {
            const client = await pool.connect();

            if (stats === 'true') {
                // Get statistics
                const totalResult = await client.query('SELECT COUNT(*) FROM radcheck WHERE attribute = $1', ['Cleartext-Password']);
                const emailResult = await client.query('SELECT COUNT(*) FROM userinfo WHERE email IS NOT NULL AND email != $1', ['']);

                client.release();
                return res.status(200).json({
                    totalUsers: parseInt(totalResult.rows[0].count),
                    withEmail: parseInt(emailResult.rows[0].count)
                });
            }

            let query = '';
            if (table === 'radcheck') {
                query = 'SELECT id, username, attribute, op, value FROM radcheck ORDER BY id DESC';
            } else if (table === 'radusergroup') {
                query = 'SELECT id, username, groupname, priority FROM radusergroup ORDER BY id DESC';
            } else if (table === 'userinfo') {
                query = 'SELECT id, username, full_name, email, phone, creation_date FROM userinfo ORDER BY id DESC';
            } else {
                client.release();
                return res.status(400).json({ error: 'Invalid table name' });
            }

            const result = await client.query(query);
            client.release();

            res.status(200).json({ users: result.rows });
        } catch (error) {
            console.error('Error fetching users:', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    }

    // DELETE - Remove user
    else if (req.method === 'DELETE') {
        const { username } = req.body;

        if (!username) {
            return res.status(400).json({ error: 'Username is required' });
        }

        try {
            const client = await pool.connect();

            await client.query('BEGIN');

            // Delete from all three tables
            await client.query('DELETE FROM radcheck WHERE username = $1', [username]);
            await client.query('DELETE FROM radusergroup WHERE username = $1', [username]);
            await client.query('DELETE FROM userinfo WHERE username = $1', [username]);

            await client.query('COMMIT');
            client.release();

            res.status(200).json({ success: true, message: `User ${username} deleted` });
        } catch (error) {
            console.error('Error deleting user:', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    }

    else {
        res.status(405).json({ error: 'Method not allowed' });
    }
}