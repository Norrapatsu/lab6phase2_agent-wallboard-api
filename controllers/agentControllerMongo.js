// controllers/agentControllerMongo.js
const AgentMongo = require('../models/AgentMongo');
const { AGENT_STATUS, VALID_STATUS_TRANSITIONS, API_MESSAGES } = require('../utils/constants');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const socketServer = require('../websocket/socketServer'); // singleton WebSocket

const agentControllerMongo = {
  // GET /api/agents
  getAllAgents: async (req, res) => {
    try {
      const { status, department, isOnline } = req.query;
      const filter = {};
      if (status) filter.status = status;
      if (department) filter.department = department;
      if (isOnline !== undefined) filter.isOnline = isOnline === 'true';

      const agents = await AgentMongo.find(filter)
        .select('-statusHistory')
        .sort({ agentCode: 1 });

      return sendSuccess(res, 'Agents retrieved successfully', agents);
    } catch (error) {
      console.error('Error in getAllAgents:', error);
      return sendError(res, API_MESSAGES.INTERNAL_ERROR, 500);
    }
  },

  // GET /api/agents/:id
  getAgentById: async (req, res) => {
    try {
      const { id } = req.params;
      const agent = await AgentMongo.findById(id);
      if (!agent) return sendError(res, API_MESSAGES.AGENT_NOT_FOUND, 404);
      return sendSuccess(res, 'Agent retrieved successfully', agent);
    } catch (error) {
      console.error('Error in getAgentById:', error);
      if (error.name === 'CastError') return sendError(res, 'Invalid agent ID format', 400);
      return sendError(res, API_MESSAGES.INTERNAL_ERROR, 500);
    }
  },

  // POST /api/agents
  createAgent: async (req, res) => {
    try {
      const agentData = req.body;

      const existingAgent = await AgentMongo.findOne({ agentCode: agentData.agentCode });
      if (existingAgent) return sendError(res, `Agent code ${agentData.agentCode} already exists`, 409);

      const newAgent = new AgentMongo(agentData);
      await newAgent.save();

      // WebSocket
      if (socketServer.io) {
        socketServer.broadcastToAllAgents('agentCreated', {
          agent: newAgent,
          timestamp: new Date()
        });
      }

      return sendSuccess(res, API_MESSAGES.AGENT_CREATED, newAgent, 201);
    } catch (error) {
      console.error('Error in createAgent:', error);
      if (error.code === 11000) {
        const field = Object.keys(error.keyPattern)[0];
        return sendError(res, `${field} already exists`, 409);
      }
      if (error.name === 'ValidationError') {
        const validationErrors = Object.values(error.errors).map(err => ({
          field: err.path,
          message: err.message
        }));
        return sendError(res, 'Validation failed', 400, validationErrors);
      }
      return sendError(res, API_MESSAGES.INTERNAL_ERROR, 500);
    }
  },

  // PUT /api/agents/:id
  updateAgent: async (req, res) => {
    try {
      const { id } = req.params;
      const updateData = req.body;

      // Remove protected fields
      delete updateData.agentCode;
      delete updateData.statusHistory;
      delete updateData.createdAt;

      const agent = await AgentMongo.findByIdAndUpdate(
        id,
        { ...updateData, updatedAt: new Date() },
        { new: true, runValidators: true }
      );

      if (!agent) return sendError(res, API_MESSAGES.AGENT_NOT_FOUND, 404);

      if (socketServer.io) {
        socketServer.broadcastToAllAgents('agentUpdated', {
          agent,
          timestamp: new Date()
        });
      }

      return sendSuccess(res, API_MESSAGES.AGENT_UPDATED, agent);
    } catch (error) {
      console.error('Error in updateAgent:', error);
      if (error.name === 'CastError') return sendError(res, 'Invalid agent ID format', 400);
      if (error.name === 'ValidationError') {
        const validationErrors = Object.values(error.errors).map(err => ({
          field: err.path,
          message: err.message
        }));
        return sendError(res, 'Validation failed', 400, validationErrors);
      }
      return sendError(res, API_MESSAGES.INTERNAL_ERROR, 500);
    }
  },

  // PATCH /api/agents/:id/status
  updateAgentStatus: async (req, res) => {
    try {
      const { id } = req.params;
      const { status, reason } = req.body;

      const agent = await AgentMongo.findById(id);
      if (!agent) return sendError(res, API_MESSAGES.AGENT_NOT_FOUND, 404);

      if (!Object.values(AGENT_STATUS).includes(status)) {
        return sendError(res, `Invalid status. Valid statuses: ${Object.values(AGENT_STATUS).join(', ')}`, 400);
      }

      const currentStatus = agent.status;
      const validTransitions = VALID_STATUS_TRANSITIONS[currentStatus];
      if (!validTransitions.includes(status)) {
        return sendError(res, `Cannot change from ${currentStatus} to ${status}. Valid transitions: ${validTransitions.join(', ')}`, 400);
      }

      await agent.updateStatus(status, reason);

      if (socketServer.io) {
        socketServer.sendToAgent(agent.agentCode, 'agentStatusChanged', {
          agentId: agent._id,
          agentCode: agent.agentCode,
          previousStatus: currentStatus,
          newStatus: status,
          reason,
          timestamp: new Date(),
          agent: {
            id: agent._id,
            agentCode: agent.agentCode,
            name: agent.name,
            status: agent.status
          }
        });

        const dashboardStats = await socketServer.getDashboardStats();
        socketServer.broadcastToAllAgents('dashboardUpdate', dashboardStats);
      }

      return sendSuccess(res, API_MESSAGES.STATUS_UPDATED, agent);
    } catch (error) {
      console.error('Error in updateAgentStatus:', error);
      if (error.name === 'CastError') return sendError(res, 'Invalid agent ID format', 400);
      return sendError(res, API_MESSAGES.INTERNAL_ERROR, 500);
    }
  },

  // DELETE /api/agents/:id
  deleteAgent: async (req, res) => {
    try {
      const { id } = req.params;
      const agent = await AgentMongo.findByIdAndDelete(id);
      if (!agent) return sendError(res, API_MESSAGES.AGENT_NOT_FOUND, 404);

      if (socketServer.io) {
        socketServer.broadcastToAllAgents('agentDeleted', {
          agentId: agent._id,
          agentCode: agent.agentCode,
          timestamp: new Date()
        });
      }

      return sendSuccess(res, API_MESSAGES.AGENT_DELETED);
    } catch (error) {
      console.error('Error in deleteAgent:', error);
      if (error.name === 'CastError') return sendError(res, 'Invalid agent ID format', 400);
      return sendError(res, API_MESSAGES.INTERNAL_ERROR, 500);
    }
  },

  // GET /api/agents/status/summary
  getStatusSummary: async (req, res) => {
    try {
      const totalAgents = await AgentMongo.countDocuments({ isActive: true });
      const statusCounts = await AgentMongo.aggregate([
        { $match: { isActive: true } },
        { $group: { _id: '$status', count: { $sum: 1 } } }
      ]);

      const statusCountsObj = {};
      Object.values(AGENT_STATUS).forEach(status => { statusCountsObj[status] = 0; });
      statusCounts.forEach(item => { statusCountsObj[item._id] = item.count; });

      const statusPercentages = {};
      Object.entries(statusCountsObj).forEach(([status, count]) => {
        statusPercentages[status] = totalAgents > 0 ? Math.round((count / totalAgents) * 100) : 0;
      });

      const onlineAgents = await AgentMongo.countDocuments({ isActive: true, isOnline: true });

      const summary = {
        totalAgents,
        onlineAgents,
        offlineAgents: totalAgents - onlineAgents,
        statusCounts: statusCountsObj,
        statusPercentages,
        lastUpdated: new Date().toISOString()
      };

      return sendSuccess(res, 'Status summary retrieved successfully', summary);
    } catch (error) {
      console.error('Error in getStatusSummary:', error);
      return sendError(res, API_MESSAGES.INTERNAL_ERROR, 500);
    }
  },

  // GET /api/agents/:id/history
  getAgentStatusHistory: async (req, res) => {
    try {
      const { id } = req.params;
      const { limit = 50, page = 1 } = req.query;

      const agent = await AgentMongo.findById(id).select('agentCode name statusHistory');
      if (!agent) return sendError(res, API_MESSAGES.AGENT_NOT_FOUND, 404);

      const startIndex = (page - 1) * limit;
      const endIndex = startIndex + parseInt(limit);

      const sortedHistory = agent.statusHistory
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
        .slice(startIndex, endIndex);

      const response = {
        agent: { id: agent._id, agentCode: agent.agentCode, name: agent.name },
        history: sortedHistory,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: agent.statusHistory.length,
          hasMore: endIndex < agent.statusHistory.length
        }
      };

      return sendSuccess(res, 'Status history retrieved successfully', response);
    } catch (error) {
      console.error('Error in getAgentStatusHistory:', error);
      if (error.name === 'CastError') return sendError(res, 'Invalid agent ID format', 400);
      return sendError(res, API_MESSAGES.INTERNAL_ERROR, 500);
    }
  }
};

module.exports = agentControllerMongo;
