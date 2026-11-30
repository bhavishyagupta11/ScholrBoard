import mongoose from 'mongoose';

const opportunitySchema = new mongoose.Schema(
  {
    driveCode: {
      type: String,
      required: [true, 'Drive code is required'],
      unique: true,
      uppercase: true,
      trim: true,
      index: true,
    },
    title: {
      type: String,
      required: [true, 'Opportunity title is required'],
      trim: true,
    },
    company: {
      type: String,
      required: [true, 'Company name is required'],
      trim: true,
    },
    location: {
      type: String,
      trim: true,
      default: '',
    },
    type: {
      type: String,
      enum: ['Full-time', 'Internship', 'Part-time'],
      required: [true, 'Opportunity type is required'],
    },
    description: {
      type: String,
      required: [true, 'Description is required'],
    },
    requirements: [
      {
        type: String,
        trim: true,
      },
    ],
    eligibility: {
      minCGPA: {
        type: Number,
        default: null,
        min: 0.0,
        max: 10.0,
      },
      eligibleDepartments: [
        {
          type: String,
          uppercase: true,
          trim: true,
        },
      ],
      minSemester: {
        type: Number,
        default: 1,
        min: 1,
        max: 8,
      },
      minAttendance: { type: Number, min: 0, max: 100, default: null },
      gpaScale: { type: Number, min: 0.1, max: 10, default: 10 },
      gpaThresholds: [{ _id: false, scale: { type: Number, required: true, min: 0.1, max: 10 }, minimum: {
        type: Number, required: true, min: 0, validate: function (v) { return v <= this.scale; },
      } }],
      passingYear: {
        type: Number,
        default: null, min: 1900, max: 2200, validate: value => value == null || Number.isInteger(value),
      },
      maxActiveBacklogs: {
        type: Number,
        default: null,
        min: 0,
      },
      minPlacementReadinessScore: {
        type: Number,
        default: null,
        min: 0,
        max: 100,
      },
    },
    salaryPackage: {
      type: Number,
      default: 0, // In INR (e.g. 1200000 for 12 LPA)
    },
    deadline: {
      type: Date,
      required: [true, 'Application deadline is required'],
    },
    status: {
      type: String,
      enum: ['Draft', 'Published', 'Closed'],
      default: 'Draft',
      index: true,
    },
    postedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Creator ID is required'],
    },
  },
  {
    timestamps: true,
  }
);

opportunitySchema.index({ status: 1, deadline: 1 });
opportunitySchema.index({ company: 'text', title: 'text' });

opportunitySchema.pre('validate', function () {
  const rules = this.eligibility;
  if (!rules) return;
  if (rules.minCGPA != null && rules.minCGPA > rules.gpaScale) this.invalidate('eligibility.minCGPA', 'Minimum GPA exceeds the threshold scale');
  const scales = (rules.gpaThresholds || []).map(t => t.scale);
  if (new Set(scales).size !== scales.length || (rules.minCGPA != null && scales.includes(rules.gpaScale))) {
    this.invalidate('eligibility.gpaThresholds', 'Specify one threshold per GPA scale');
  }
});
const Opportunity = mongoose.model('Opportunity', opportunitySchema);
export default Opportunity;
